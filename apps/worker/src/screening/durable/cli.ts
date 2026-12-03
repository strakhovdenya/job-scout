import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  loadRuntimeConfig,
  screeningRequestDigestSchema,
} from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  probeEmulator,
  type ScreeningTarget,
} from '@job-scout/firestore';
import { z } from 'zod';
import { loadHeldOutScreeningInputs } from '../evaluate-catalog.ts';
import {
  boundedEffect,
  capabilitySchema,
  commandSchema,
  frozenLabels,
} from './admission.ts';
import { executeDurableScreening } from './execute.ts';
import type { DurableScreeningRun } from './contracts.ts';

const firestoreHost = '127.0.0.1:8082';
const projectId = 'demo-job-scout-eval';
const emulatorImage = 'job-scout-firestore-emulator:local';
const execute = promisify(execFile);
const port = z.int().min(1).max(65535);
const manifestSchema = z.strictObject({
  command: commandSchema,
  capability: capabilitySchema,
  store: z.strictObject({
    processId: z.string().regex(/^[1-9]\d{0,15}$/),
    volumeId: screeningRequestDigestSchema,
    hubPort: port,
    continuity: z.enum(['current', 'reset', 'restored']).default('current'),
  }),
  transport: z.strictObject({
    port,
    ca: z.string().max(16 * 1024),
  }),
  catalogRoot: z.string().min(1).max(4096).optional(),
});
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

async function privateManifest(file: string) {
  const expected = await lstat(file, { bigint: true });
  if (
    !expected.isFile() ||
    expected.size < 1 ||
    expected.size > 32_768 ||
    resolve(await realpath(file)) !== resolve(file)
  ) {
    throw new Error('Invalid evaluation manifest');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const observed = await handle.stat({ bigint: true });
    if (
      expected.ino !== observed.ino ||
      expected.dev !== observed.dev ||
      expected.size !== observed.size
    ) {
      throw new Error('Invalid evaluation manifest');
    }
    const buffer = Buffer.alloc(Number(observed.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const final = await handle.stat({ bigint: true });
    if (
      bytesRead !== Number(observed.size) ||
      final.mtimeNs !== observed.mtimeNs ||
      final.ctimeNs !== observed.ctimeNs
    ) {
      throw new Error('Invalid evaluation manifest');
    }
    const raw: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, bytesRead),
      ),
    );
    return manifestSchema.parse(raw);
  } finally {
    await handle.close();
  }
}

function isEvaluationEnvironment(env: NodeJS.ProcessEnv) {
  const forbidden =
    /^(?:GROQ_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_API_KEY|DOCKER_HOST|DOCKER_CONTEXT)$/i;
  return (
    (env.JOBSCOUT_ENV === 'test' || env.JOBSCOUT_ENV === 'local') &&
    env.NODE_ENV !== 'production' &&
    env.JOBSCOUT_PROVIDER_MODE === 'offline' &&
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
  const config = loadRuntimeConfig(env);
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
): Promise<DurableScreeningRun> {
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
  if (manifest.command.manifest.labelManifestDigest !== frozenLabels) {
    return { kind: 'refused', reason: 'invalid_manifest' };
  }
  const ca = new X509Certificate(manifest.transport.ca);
  if (!ca.ca) {
    return { kind: 'refused', reason: 'invalid_transport' };
  }
  const now = () => performance.now();
  return executeDurableScreening(manifest.command, {
    now,
    utcNow: () => Date.now(),
    signal,
    verifyTarget: () => verifyStore(manifest, env, signal),
    verifyCapability: () => Promise.resolve(manifest.capability),
    readInputs: () =>
      loadHeldOutScreeningInputs(
        {
          signal,
          monotonicNow: now,
          executionDeadlineMs: now() + 5_000,
        },
        manifest.catalogRoot,
      ),
    loadCredential: () => Promise.resolve('synthetic-controlled-credential'),
    wait: (delayMs, abort) => wait(delayMs, undefined, { signal: abort }),
    offlineTransport: {
      port: manifest.transport.port,
      ca: ca.toString(),
      resolve: () => Promise.resolve('127.0.0.1'),
      observeStart() {
        // The adapter and durable attempt journal record the physical start.
      },
    },
  });
}
