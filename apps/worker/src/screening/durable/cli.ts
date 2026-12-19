import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  canonicalIngestionJson,
  loadRuntimeConfig,
  rankingDecisionsVersion,
  screeningRequestDigestSchema,
} from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  probeEmulator,
  type ScreeningTarget,
} from '@job-scout/firestore';
import { z } from 'zod';
import {
  loadDurableScreeningInputs,
  loadRankingEvaluationInputs,
} from '../evaluate-catalog.ts';
import { runDurableScreeningEvaluation } from '../durable-evaluation.ts';
import {
  rankingCapabilitySchema,
  rankingCommandSchema,
  decisionsCapabilitySchema,
  decisionsCommandSchema,
} from '../ranking-evaluation-contracts.ts';
import type { RankingRun } from '../ranking-evaluation.ts';
import type { DecisionsRun } from '../ranking-decisions-evaluation.ts';
import {
  boundedEffect,
  commandSchema,
  commandV3Schema,
  frozenLabels,
  liveCapabilitySchema,
  liveCapabilityV3Schema,
  offlineCapabilitySchema,
  offlineCapabilityV3Schema,
  selectDurableCatalog,
} from './admission.ts';
import { executeDurableScreening } from './execute.ts';
import type {
  DurableScreeningEffects,
  DurableScreeningRun,
  DurableScreeningRunV3,
} from './contracts.ts';

const firestoreHost = '127.0.0.1:8082';
const projectId = 'demo-job-scout-eval';
const emulatorImage = 'job-scout-firestore-emulator:local';
const execute = promisify(execFile);
const port = z.int().min(1).max(65535);
const commonManifest = z.strictObject({
  command: z.union([commandSchema, commandV3Schema]),
  store: z.strictObject({
    processId: z.string().regex(/^[1-9]\d{0,15}$/),
    volumeId: screeningRequestDigestSchema,
    hubPort: port,
    continuity: z.enum(['current', 'reset', 'restored']).default('current'),
  }),
  catalogRoot: z.string().min(1).max(4096).optional(),
});
const transportSchema = z.strictObject({ port, ca: z.string().max(16 * 1024) });
const offlineManifest = commonManifest.extend({
  capability: z.union([offlineCapabilitySchema, offlineCapabilityV3Schema]),
  transport: transportSchema,
});
const rankingCliManifest = commonManifest.extend({
  command: rankingCommandSchema,
  capability: rankingCapabilitySchema,
  transport: transportSchema,
});
const decisionsCliManifest = rankingCliManifest.extend({
  command: decisionsCommandSchema,
  capability: decisionsCapabilitySchema,
});
const approvalSchema = commonManifest.extend({
  command: z.union([
    commandSchema.omit({ logicalCommandId: true }),
    commandV3Schema.omit({ logicalCommandId: true }),
  ]),
  capability: z.union([liveCapabilitySchema, liveCapabilityV3Schema]),
});
const manifestSchema = z.union([
  decisionsCliManifest,
  rankingCliManifest,
  offlineManifest,
  commonManifest,
]);
type CliManifest = z.output<typeof manifestSchema>;

function isRankingManifest(
  manifest: CliManifest,
): manifest is z.output<
  typeof rankingCliManifest | typeof decisionsCliManifest
> {
  return (
    'schemaVersion' in manifest.command.manifest &&
    (manifest.command.manifest.schemaVersion === 'ranking-v1' ||
      manifest.command.manifest.schemaVersion === rankingDecisionsVersion)
  );
}
const binding = z.object({
  HostIp: z.literal('127.0.0.1'),
  HostPort: z.string(),
});
const storeSchema = z.tuple([
  z.object({
    Id: screeningRequestDigestSchema,
    Image: z.string(),
    Config: z.object({
      Env: z.string().array(),
      Image: z.literal(emulatorImage),
    }),
    State: z.object({ Running: z.literal(true), Pid: z.int().positive() }),
    Mounts: z.array(z.unknown()).length(0),
    NetworkSettings: z.object({
      Ports: z.object({
        '8080/tcp': z.tuple([binding]),
        '4400/tcp': z.tuple([binding]),
      }),
    }),
  }),
]);

async function localDocument(file: string, limit: number) {
  const expected = await lstat(file, { bigint: true });
  if (
    !expected.isFile() ||
    expected.size < 1 ||
    expected.size > limit ||
    resolve(await realpath(file)) !== resolve(file)
  ) {
    throw new Error('Invalid evaluation file');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const observed = await handle.stat({ bigint: true });
    if (
      expected.ino !== observed.ino ||
      expected.dev !== observed.dev ||
      expected.size !== observed.size
    ) {
      throw new Error('Invalid evaluation file');
    }
    const buffer = Buffer.alloc(Number(observed.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const final = await lstat(file, { bigint: true });
    if (
      bytesRead !== Number(observed.size) ||
      !final.isFile() ||
      final.ino !== observed.ino ||
      final.dev !== observed.dev ||
      final.mtimeNs !== observed.mtimeNs ||
      final.ctimeNs !== observed.ctimeNs
    ) {
      throw new Error('Invalid evaluation file');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(
      buffer.subarray(0, bytesRead),
    );
  } finally {
    await handle.close();
  }
}

async function privateManifest(file: string) {
  return manifestSchema.parse(JSON.parse(await localDocument(file, 32_768)));
}

export function createLocalApprovalVerifier(
  manifest: z.output<typeof commonManifest>,
  file: string,
) {
  const { logicalCommandId: _, ...command } = manifest.command;
  const execution = canonicalIngestionJson({ ...manifest, command });
  let approved:
    | {
        contents: string;
        capability: z.output<typeof approvalSchema>['capability'];
      }
    | undefined;

  return async () => {
    try {
      const contents = await localDocument(file, 32_768);
      if (approved) {
        return contents === approved.contents ? approved.capability : null;
      }
      const { capability, ...scope } = approvalSchema.parse(
        JSON.parse(contents),
      );
      if (canonicalIngestionJson(scope) !== execution) {
        return null;
      }
      approved = { contents, capability };
      return capability;
    } catch {
      return null;
    }
  };
}

function isEvaluationEnvironment(env: NodeJS.ProcessEnv) {
  const forbidden =
    /^(?:GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_API_KEY|DOCKER_HOST|DOCKER_CONTEXT)$/i;
  const offline =
    env.JOBSCOUT_PROVIDER_MODE === 'offline' &&
    (env.JOBSCOUT_ENV === 'test' || env.JOBSCOUT_ENV === 'local') &&
    !Object.keys(env).some((key) => /^GROQ_API_KEY$/i.test(key));
  const live =
    env.JOBSCOUT_PROVIDER_MODE === 'live_integration' &&
    env.JOBSCOUT_ENV === 'local';
  return (
    (offline || live) &&
    env.NODE_ENV !== 'production' &&
    env.GOOGLE_CLOUD_PROJECT === projectId &&
    env.FIRESTORE_EMULATOR_HOST === firestoreHost &&
    !Object.keys(env).some((key) => forbidden.test(key))
  );
}

async function verifyStore(
  manifest: z.output<typeof manifestSchema>,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ScreeningTarget | null> {
  const { processId, volumeId, hubPort, continuity } = manifest.store;
  const dockerOptions = {
    timeout: 4_000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    signal,
    env: {
      PATH: env.PATH,
      SystemRoot: env.SystemRoot,
      WINDIR: env.WINDIR,
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
    },
  };
  const { stdout } = await execute(
    'docker',
    ['--context', 'default', 'inspect', '--type', 'container', volumeId],
    dockerOptions,
  );
  const [container] = storeSchema.parse(JSON.parse(stdout));
  const image = await execute(
    'docker',
    [
      '--context',
      'default',
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      emulatorImage,
    ],
    dockerOptions,
  );
  const { Ports } = container.NetworkSettings;
  if (
    container.Id !== volumeId ||
    container.Image !== image.stdout.trim() ||
    String(container.State.Pid) !== processId ||
    !container.Config.Env.includes('GOOGLE_CLOUD_PROJECT=' + projectId) ||
    !container.Config.Env.includes('EMULATOR_PERSIST=false') ||
    Ports['8080/tcp'][0].HostPort !== '8082' ||
    Ports['4400/tcp'][0].HostPort !== String(hubPort)
  ) {
    return null;
  }
  const hubUrl = 'http://127.0.0.1:' + String(hubPort);
  const inventory = await fetch(hubUrl + '/emulators', {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
  });
  if (!inventory.ok) {
    return null;
  }
  z.object({ firestore: z.object({ port: z.literal(8080) }) }).parse(
    await inventory.json(),
  );
  const config = loadRuntimeConfig({
    JOBSCOUT_ENV: env.JOBSCOUT_ENV,
    JOBSCOUT_PROVIDER_MODE: env.JOBSCOUT_PROVIDER_MODE,
    GOOGLE_CLOUD_PROJECT: env.GOOGLE_CLOUD_PROJECT,
    FIRESTORE_EMULATOR_HOST: env.FIRESTORE_EMULATOR_HOST,
    JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: env.JOBSCOUT_AI_MAX_REQUESTS_PER_RUN,
    JOBSCOUT_AI_MAX_TOKENS_PER_RUN: env.JOBSCOUT_AI_MAX_TOKENS_PER_RUN,
  });
  await probeEmulator(assertLocalEmulatorTarget(config));
  return {
    config,
    role: 'evaluation',
    datasetId: manifest.command.manifest.datasetId,
    store: { processId, volumeId, hubUrl, continuity },
  };
}

export async function runEvaluationCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<
  DurableScreeningRun | DurableScreeningRunV3 | RankingRun | DecisionsRun
> {
  if (
    args.length !== 4 ||
    args[0] !== '--target' ||
    args[1] !== 'evaluation' ||
    args[2] !== '--manifest' ||
    !args[3]
  ) {
    return { kind: 'refused', reason: 'invalid_arguments' };
  }
  if (!isEvaluationEnvironment(env)) {
    return { kind: 'refused', reason: 'invalid_environment' };
  }
  const path = args[3];
  const manifest = await boundedEffect(() => privateManifest(path), signal);
  if (isRankingManifest(manifest)) {
    if (env.JOBSCOUT_PROVIDER_MODE !== 'offline') {
      return { kind: 'refused', reason: 'invalid_manifest' };
    }
    const now = () => performance.now();
    const schemaVersion = manifest.command.manifest.schemaVersion;
    if (
      schemaVersion === rankingDecisionsVersion &&
      Object.keys(env).some((key) =>
        /^(?:GOOGLE_API_KEY|GEMINI_API_KEY)(?:_|$)/iu.test(key),
      )
    ) {
      return { kind: 'refused', reason: 'invalid_environment' };
    }
    const effects = {
      now,
      utcNow: () => Date.now(),
      signal,
      verifyTarget: () => verifyStore(manifest, env, signal),
      verifyCapability: () => Promise.resolve(manifest.capability),
      verifyApplicability: () => Promise.resolve(true),
      readInputs: (deadlineMs: number) =>
        loadRankingEvaluationInputs(
          {
            monotonicNow: now,
            executionDeadlineMs: deadlineMs,
            signal,
          },
          manifest.catalogRoot,
          schemaVersion,
        ),
      loadCredential: () => Promise.resolve('synthetic-controlled-credential'),
      wait: (delayMs: number, abort: AbortSignal) =>
        wait(delayMs, undefined, { signal: abort }),
      offlineTransport: {
        ...manifest.transport,
        resolve: () => Promise.resolve('127.0.0.1'),
        observeStart() {
          // The attempt journal records physical starts.
        },
      },
    };
    if (schemaVersion === rankingDecisionsVersion) {
      return runDurableScreeningEvaluation(
        decisionsCommandSchema.parse(manifest.command),
        effects,
      );
    }
    return runDurableScreeningEvaluation(
      rankingCommandSchema.parse(manifest.command),
      effects,
    );
  }
  const commandV3 = commandV3Schema.safeParse(manifest.command);
  if (
    !commandV3.success &&
    manifest.command.manifest.labelManifestDigest !== frozenLabels
  ) {
    return { kind: 'refused', reason: 'invalid_manifest' };
  }
  const catalog = selectDurableCatalog(commandV3.data?.manifest);
  if (!catalog) {
    return { kind: 'refused', reason: 'invalid_manifest' };
  }
  const live = env.JOBSCOUT_PROVIDER_MODE === 'live_integration';
  if (live === 'capability' in manifest) {
    return { kind: 'refused', reason: 'invalid_manifest' };
  }
  const verifyCapability =
    'capability' in manifest
      ? () => Promise.resolve(manifest.capability)
      : createLocalApprovalVerifier(
          manifest,
          join(
            userInfo().homedir,
            '.jobscout',
            'groq-evaluation-approval.json',
          ),
        );
  let transport;
  if ('transport' in manifest) {
    const ca = new X509Certificate(manifest.transport.ca);
    if (!ca.ca) {
      return { kind: 'refused', reason: 'invalid_transport' };
    }
    transport = {
      port: manifest.transport.port,
      ca: ca.toString(),
      resolve: () => Promise.resolve('127.0.0.1'),
      observeStart() {
        // The adapter and durable attempt journal record the physical start.
      },
    };
  }
  const now = () => performance.now();
  const effects: DurableScreeningEffects = {
    now,
    utcNow: () => Date.now(),
    signal,
    verifyTarget: () => verifyStore(manifest, env, signal),
    verifyCapability,
    readInputs: (deadlineMs) =>
      loadDurableScreeningInputs(
        catalog.inputCatalog,
        {
          signal,
          monotonicNow: now,
          executionDeadlineMs: deadlineMs,
        },
        manifest.catalogRoot,
      ),
    loadCredential: () =>
      Promise.resolve(
        live ? (env.GROQ_API_KEY ?? '') : 'synthetic-controlled-credential',
      ),
    wait: (delayMs, abort) => wait(delayMs, undefined, { signal: abort }),
    ...(transport ? { offlineTransport: transport } : {}),
  };
  if (commandV3.success) {
    return executeDurableScreening(commandV3.data, effects);
  }
  return executeDurableScreening(manifest.command, effects);
}
