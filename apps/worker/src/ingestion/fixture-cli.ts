import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createIngestionRepository,
  probeEmulator,
} from '@job-scout/firestore';
import { runIngestionCli } from './cli.ts';
import type { SettingsFor } from './config.ts';
import { createHttpAttempt, type DispatchBodyReader } from './http.ts';
import {
  isPersistentCommand,
  persistentCommandLimitMs,
} from './persistent-cli.ts';
import { isVerifiedFixtureTarget } from './run.ts';
import { jobicyFeedRequest } from './sources/jobicy/jobicy.ts';

const CURSOR = 'synthetic-second-page';
const DAY_MS = 86_400_000;
const MEBIBYTE = 1024 ** 2;

function createFixtureSettings(now: string): SettingsFor<'jobicy'> {
  const expires = new Date(Date.parse(now) + DAY_MS).toISOString();
  return {
    source: 'jobicy',
    enabled: true,
    hostname: 'jobicy.com',
    feedEndpoint: 'https://jobicy.com/api/jobs',
    statusEndpoint: 'https://jobicy.com/api/jobs/status',
    policy: {
      source: 'jobicy',
      revision: 'synthetic-fixtures',
      references: ['https://jobicy.com/jobs-rss-feed'],
      verifiedOn: now.slice(0, 10),
      validUntil: expires,
      scope: 'private_local',
      collect: 'allowed',
      status: 'allowed',
      store: 'allowed',
      display: 'allowed',
      measure: 'allowed',
      export: 'blocked',
      ai: 'blocked',
      attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
      retention: 'jobicy_pilot',
      retainNonIdentifyingAggregates: false,
    },
    filters: {
      count: 50,
      geo: 'germany,europe,anywhere',
      industry: 'engineering',
    },
    budgets: {
      maxPages: 2,
      maxRecords: 100,
      maxFeedAttempts: 4,
      maxStatusAttempts: 56,
      maxAttempts: 60,
      maxFeedBodyBytes: 4 * MEBIBYTE,
      maxStatusBodyBytes: 32 * 1024,
      maxFeedBytes: 16 * MEBIBYTE,
      maxStatusBytes: 1.75 * MEBIBYTE,
      maxBytes: 17.75 * MEBIBYTE,
      maxElapsedMs: 210_000,
      feedElapsedMs: 30_000,
      attemptTimeoutMs: 4_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 2_800,
      confirmationIntervalMs: DAY_MS,
      maxRetries: 1,
    },
  };
}

function fixtureBody(jobs: readonly unknown[], nextCursor: string | null) {
  return new TextEncoder().encode(
    JSON.stringify({
      success: true,
      statusCode: 200,
      apiVersion: 'fixture',
      jobCount: jobs.length,
      nextCursor,
      hasMore: nextCursor !== null,
      jobs,
    }),
  );
}

function createFixtureReader(bytes: Uint8Array): DispatchBodyReader {
  let offset = 0;
  return {
    read(maxBytes) {
      if (offset === bytes.byteLength) {
        return Promise.resolve(null);
      }
      const chunk = bytes.subarray(offset, offset + maxBytes);
      offset += chunk.byteLength;
      return Promise.resolve(chunk);
    },
    isExhausted: () => offset === bytes.byteLength,
    close() {
      offset = bytes.byteLength;
    },
  };
}

function fixtureStatusIds(
  url: URL,
  endpoint: string,
): readonly number[] | null {
  const ids = url.searchParams.get('ids')?.split(',') ?? [];
  if (
    url.origin + url.pathname !== endpoint ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.searchParams.size !== 1 ||
    ids.length < 1 ||
    ids.length > 100 ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (id) =>
        !Number.isSafeInteger(Number(id)) ||
        Number(id) <= 0 ||
        String(Number(id)) !== id,
    )
  ) {
    return null;
  }
  return ids.map(Number);
}
function bindFixtureAttempt(
  settings: SettingsFor<'jobicy'>,
  now: () => string,
  elapsedMs: () => number,
) {
  const pages = new Map([
    [jobicyFeedRequest(settings, null).url, fixtureBody([], CURSOR)],
    [
      jobicyFeedRequest(settings, CURSOR).url,
      fixtureBody(
        [
          {
            id: 17,
            jobTitle: 'Fictional Platform Engineer',
            companyName: 'Synthetic Junction',
            url: 'https://jobicy.com/jobs/17-synthetic-example',
            jobDescription:
              '<p>Build an offline tool.</p><p>Review it with the team.</p>',
          },
        ],
        null,
      ),
    ],
  ]);

  return createHttpAttempt({
    isAllowedTarget: ({ source, phase, url }) =>
      source === 'jobicy' &&
      (phase === 'feed'
        ? pages.has(url.href)
        : fixtureStatusIds(url, settings.statusEndpoint) !== null),
    // A synthetic address exercises the T1a guard without calling a resolver.
    lookup: () => Promise.resolve(['93.184.215.14']),
    dispatch: ({ url }) => {
      const ids = fixtureStatusIds(new URL(url), settings.statusEndpoint);
      let bytes = pages.get(url);
      if (ids !== null) {
        bytes = new TextEncoder().encode(
          JSON.stringify({
            success: true,
            statusCode: 200,
            checkedAt: now(),
            jobCount: ids.length,
            jobs: ids.map((id) => ({ id, status: 'active' })),
          }),
        );
      }
      if (bytes === undefined) {
        throw new Error('Unknown fixture request');
      }
      return Promise.resolve({
        status: 200,
        retryAfter: [],
        contentType: ['application/json'],
        contentEncoding: [],
        contentLength: [String(bytes.byteLength)],
        body: createFixtureReader(bytes),
      });
    },
    now,
    elapsedMs,
    scheduleTimeout(delayMs, onTimeout) {
      const timer = setTimeout(onTimeout, delayMs);
      return () => {
        clearTimeout(timer);
      };
    },
  });
}

const now = () => new Date().toISOString();
const elapsedMs = () => performance.now();
const settings = createFixtureSettings(now());
const controller = new AbortController();
const commandName = process.argv[2];
let commandTimer: ReturnType<typeof setTimeout> | undefined;
if (isPersistentCommand(commandName)) {
  commandTimer = setTimeout(() => {
    if (controller.signal.aborted) {
      process.exit(controller.signal.reason === 143 ? 143 : 130);
    }
    console.error('time_cap');
    process.exit(1);
  }, persistentCommandLimitMs(commandName));
}
let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
function requestShutdown(exitCode: 130 | 143) {
  if (controller.signal.aborted) {
    return;
  }
  controller.abort(exitCode);
  // A non-cancellable SDK call may keep the client open past the grace period.
  shutdownTimer = setTimeout(() => process.exit(exitCode), 5_000).unref();
}
const onInterrupt = () => {
  requestShutdown(130);
};
const onTerminate = () => {
  requestShutdown(143);
};
process.once('SIGINT', onInterrupt);
process.once('SIGTERM', onTerminate);

try {
  const code = await runIngestionCli(process.argv.slice(2), {
    env: process.env,
    readSourceSettings: () => Promise.resolve(settings),
    now,
    elapsedMs,
    createRunId: randomUUID,
    signal: controller.signal,
    attempt: bindFixtureAttempt(settings, now, elapsedMs),
    persistent: {
      createDatasetId: randomUUID,
      jitterMs: () => randomInt(251),
      async sleep(delayMs, signal) {
        await sleep(Math.ceil(delayMs), undefined, { signal });
      },
      async connect(runtime, clocks, signal) {
        const verify = () => {
          const target = {
            environment: process.env.JOBSCOUT_ENV,
            emulatorHost: process.env.FIRESTORE_EMULATOR_HOST,
            projectId: process.env.GOOGLE_CLOUD_PROJECT,
          };
          if (
            runtime.providerMode !== 'offline' ||
            process.env.JOBSCOUT_PROVIDER_MODE !== 'offline' ||
            runtime.firestore.mode !== 'emulator' ||
            !isVerifiedFixtureTarget(target) ||
            runtime.environment !== target.environment ||
            runtime.firestore.emulatorHost !== target.emulatorHost ||
            runtime.googleCloudProject !== target.projectId ||
            signal.aborted ||
            clocks.elapsedMs() >= clocks.command.deadlineMs
          ) {
            throw new Error('Fixture target unavailable');
          }
        };
        verify();
        await probeEmulator(assertLocalEmulatorTarget(runtime), (url, init) => {
          const budget = Math.max(
            1,
            Math.ceil(clocks.command.deadlineMs - clocks.elapsedMs()),
          );
          const deadline = AbortSignal.timeout(budget);
          const combined =
            init?.signal === null || init?.signal === undefined
              ? AbortSignal.any([signal, deadline])
              : AbortSignal.any([init.signal, signal, deadline]);
          return fetch(url, { ...init, signal: combined });
        });
        verify();
        const db = createFirestore(runtime);
        try {
          const repository = createIngestionRepository(db, clocks);
          return {
            repository,
            statusRepository: repository,
            async close() {
              await db.terminate();
            },
          };
        } catch (error) {
          await db.terminate();
          throw error;
        }
      },
    },
    stdout: (line) => {
      console.log(line);
    },
    stderr: (line) => {
      console.error(line);
    },
  });
  process.exitCode = code;
  if (controller.signal.aborted) {
    process.exitCode = controller.signal.reason === 143 ? 143 : 130;
  }
} finally {
  clearTimeout(commandTimer);
  clearTimeout(shutdownTimer);
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onTerminate);
}
