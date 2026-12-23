import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  screeningLimits,
  sourcePolicySchema,
  type RuntimeConfig,
} from '@job-scout/core';
import { z } from 'zod';
import { createNodeHttpsDispatch } from '../ingestion/http.ts';
import { readPrivateJson } from './private-paths.ts';
import { runForeground, type ForegroundInput } from './session.ts';

const execute = promisify(execFile);
const image = 'job-scout-firestore-emulator:local';
const storageRoot = '/home/node/emulator/data';
const boundedName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}\.json$/u);
const configSchema = z.strictObject({
  sessionId: z.uuid(),
  datasetId: z.uuid(),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  profilePath: z.string().min(1).max(4096),
  reportRoot: z.string().min(1).max(4096),
  practicalEvidence: boundedName,
  activation: z.strictObject({
    ownerApproval: boundedName,
    sourcePermission: boundedName,
    providerTerms: boundedName,
    dataHandling: boundedName,
    quotaContinuity: boundedName,
    credentialReference: z.literal('env:JOBSCOUT_FIRST_TEST_API_KEY'),
    himalayasSourcePermission: boundedName.optional(),
  }),
  sourcePolicy: z
    .strictObject({
      ...sourcePolicySchema.shape,
      source: z.literal('jobicy'),
      ai: z.literal('allowed'),
    })
    .refine(
      (value) =>
        sourcePolicySchema.safeParse({ ...value, ai: 'blocked' }).success,
    ),
  himalayasPolicy: z
    .strictObject({
      ...sourcePolicySchema.shape,
      source: z.literal('himalayas'),
      ai: z.literal('allowed'),
    })
    .refine(
      (value) =>
        sourcePolicySchema.safeParse({ ...value, ai: 'blocked' }).success,
    )
    .optional(),
  himalayasFilters: z
    .strictObject({
      q: z.string().min(1).max(100).optional(),
      country: z
        .string()
        .regex(/^[A-Z]{2}$/u)
        .optional(),
      sort: z
        .enum([
          'relevant',
          'recent',
          'salaryAsc',
          'salaryDesc',
          'nameAToZ',
          'nameZToA',
          'jobs',
        ])
        .optional(),
      maxPages: z.int().min(1).max(10).optional(),
    })
    .optional(),
  limits: z.strictObject({
    elapsedMs: z.int().positive(),
    finalizationMs: z.int().positive(),
    records: z.int().positive(),
    reportEntries: z.int().positive(),
    reportBytes: z.int().positive(),
    requests: z.int().positive(),
    maxConcurrency: z
      .int()
      .min(1)
      .max(screeningLimits.maxConcurrency)
      .optional(),
  }),
});

const practicalSchema = z.strictObject({
  issue: z.literal(52),
  verifiedRevision: z.string().regex(/^[a-f0-9]{40}$/u),
  datasetRole: z.literal('owner_first_test'),
  reportRecords: z.literal(300),
  cleanRestartCycles: z.int().min(2),
  verifiedFinalizationMs: z.int().positive(),
  windowsAcl: z.literal('owner_only'),
  windowsReparse: z.literal('refused'),
  windowsPublication: z.literal('exact_readback_and_cleanup'),
});

const port = (number: string) =>
  z.tuple([
    z.object({ HostIp: z.literal('127.0.0.1'), HostPort: z.literal(number) }),
  ]);
const instanceSchema = z.tuple([
  z.object({
    Id: z.string(),
    Image: z.string(),
    State: z.object({ Running: z.literal(true), StartedAt: z.string() }),
    Config: z.object({ Env: z.array(z.string()) }),
    Mounts: z.tuple([
      z.object({
        Type: z.literal('volume'),
        Name: z.string(),
        Destination: z.literal(storageRoot),
      }),
    ]),
    NetworkSettings: z.object({
      Ports: z.object({ '8080/tcp': port('8083'), '4400/tcp': port('4403') }),
    }),
  }),
]);

function nodeLookup(hostname: string) {
  return lookup(hostname, { all: true, family: 4 }).then((addresses) =>
    addresses.map(({ address }) => address),
  );
}

export async function runOwnerCommand(
  configPath: string,
  target: RuntimeConfig,
  signal: AbortSignal,
  options?: { readonly autoSessionId?: boolean },
) {
  if (
    target.environment !== 'local' ||
    target.providerMode !== 'offline' ||
    target.firestore.mode !== 'emulator' ||
    target.firestore.emulatorHost !== '127.0.0.1:8083' ||
    target.googleCloudProject !== 'demo-job-scout-first-test'
  ) {
    throw new Error('Unverified private role');
  }
  const config = configSchema.parse(await readPrivateJson(configPath));
  const configRoot = dirname(configPath);
  const readEvidence = (name: string) =>
    readPrivateJson(join(configRoot, boundedName.parse(name)));
  const practical = practicalSchema.parse(
    await readEvidence(config.practicalEvidence),
  );
  if (config.limits.finalizationMs < practical.verifiedFinalizationMs) {
    throw new Error('Insufficient verified finalization');
  }
  const dockerHost =
    process.platform === 'win32'
      ? 'npipe:////./pipe/docker_engine'
      : 'unix:///var/run/docker.sock';
  const docker = (args: string[]) =>
    execute('docker', ['--host', dockerHost, ...args], {
      timeout: 4_000,
      maxBuffer: 128 * 1024,
      signal,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: process.env.USERPROFILE,
        HOME: process.env.HOME,
      },
    });
  const inspectStore = async () => {
    const [imageResult, container] = await Promise.all([
      docker(['image', 'inspect', image, '--format', '{{.Id}}']),
      docker(['inspect', config.containerId]),
    ]);
    const [instance] = instanceSchema.parse(JSON.parse(container.stdout));
    if (
      instance.Id !== config.containerId ||
      instance.Image !== imageResult.stdout.trim() ||
      !instance.Config.Env.includes(
        'GOOGLE_CLOUD_PROJECT=demo-job-scout-first-test',
      ) ||
      !instance.Config.Env.includes('EMULATOR_PERSIST=true')
    ) {
      throw new Error('Unverified private Emulator');
    }
    return {
      processId: instance.State.StartedAt,
      volumeId: instance.Mounts[0].Name,
      hubUrl: 'http://127.0.0.1:4403',
      storageRoot,
    };
  };
  const settings: ForegroundInput['settings'] = {
    source: 'jobicy',
    enabled: true,
    policy: config.sourcePolicy,
    hostname: 'jobicy.com',
    feedEndpoint: 'https://jobicy.com/api/jobs',
    statusEndpoint: 'https://jobicy.com/api/jobs/status',
    filters: {
      count: 50,
      geo: 'germany,europe,anywhere',
      industry: 'engineering',
    },
    budgets: {
      maxPages: 2,
      maxRecords: 100,
      maxFeedAttempts: 4,
      maxStatusAttempts: 6,
      maxAttempts: 10,
      maxFeedBodyBytes: 4 * 1024 ** 2,
      maxStatusBodyBytes: 32 * 1024,
      maxFeedBytes: 16 * 1024 ** 2,
      maxStatusBytes: 192 * 1024,
      maxBytes: 16 * 1024 ** 2 + 192 * 1024,
      maxElapsedMs: 210_000,
      feedElapsedMs: 30_000,
      attemptTimeoutMs: 15_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 300,
      confirmationIntervalMs: 86_400_000,
      maxRetries: 1,
    },
  };
  const himalayasMaxPages = config.himalayasFilters?.maxPages ?? 2;
  const himalayasSettings: ForegroundInput['himalayasSettings'] =
    config.himalayasPolicy
      ? {
          source: 'himalayas',
          enabled: true,
          policy: config.himalayasPolicy,
          hostname: 'himalayas.app',
          feedEndpoint: 'https://himalayas.app/jobs/api/search',
          filters: {
            count: 20,
            q: config.himalayasFilters?.q ?? 'typescript',
            country: config.himalayasFilters?.country ?? 'DE',
            sort: config.himalayasFilters?.sort ?? 'recent',
          },
          budgets: {
            maxPages: himalayasMaxPages,
            maxRecords: himalayasMaxPages * 20,
            maxFeedAttempts: himalayasMaxPages * 2,
            maxStatusAttempts: 0,
            maxAttempts: himalayasMaxPages * 2,
            maxFeedBodyBytes: 4 * 1024 ** 2,
            maxStatusBodyBytes: 0,
            maxFeedBytes: 16 * 1024 ** 2,
            maxStatusBytes: 0,
            maxBytes: 16 * 1024 ** 2,
            maxElapsedMs: 210_000,
            feedElapsedMs: 90_000,
            attemptTimeoutMs: 30_000,
            minRequestSpacingMs: 1_000,
            maxRetainedRecords: 300,
            confirmationIntervalMs: 86_400_000,
            maxRetries: 1,
          },
        }
      : undefined;
  const autoSessionId = options?.autoSessionId === true;
  return runForeground(
    {
      mode: 'owner_first_test',
      sessionId: autoSessionId ? randomUUID() : config.sessionId,
      ...(autoSessionId ? { autoSessionId: true } : {}),
      datasetId: config.datasetId,
      target,
      settings,
      ...(himalayasSettings ? { himalayasSettings } : {}),
      profilePath: config.profilePath,
      privateRoot: config.reportRoot,
      store: { hubUrl: 'http://127.0.0.1:4403', storageRoot },
      limits: {
        ...config.limits,
        maxConcurrency:
          config.limits.maxConcurrency ?? screeningLimits.maxConcurrency,
      },
      activation: {
        ownerApproval: config.activation.ownerApproval,
        sourcePermission: config.activation.sourcePermission,
        providerTerms: config.activation.providerTerms,
        dataHandling: config.activation.dataHandling,
        quotaContinuity: config.activation.quotaContinuity,
        credentialReference: config.activation.credentialReference,
        ...(config.activation.himalayasSourcePermission === undefined
          ? {}
          : {
              himalayasSourcePermission:
                config.activation.himalayasSourcePermission,
            }),
      },
    },
    {
      now: () => performance.now(),
      utcNow: Date.now,
      signal,
      async wait(ms) {
        await sleep(ms, undefined, { signal });
      },
      lookupSource: nodeLookup,
      dispatchSource: createNodeHttpsDispatch(),
      lookupDecisions: async (hostname) =>
        (await nodeLookup(hostname)).slice(0, 1),
      loadCredential(reference) {
        if (reference !== 'env:JOBSCOUT_FIRST_TEST_API_KEY') {
          return Promise.resolve('');
        }
        return Promise.resolve(process.env.JOBSCOUT_FIRST_TEST_API_KEY ?? '');
      },
      readEvidence,
      inspectStore,
    },
  );
}
