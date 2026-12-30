import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import type {
  DirectRankRecord,
  DirectRankStore,
  SourceRankingCandidate,
} from '@job-scout/firestore';
import { describe, expect, it, vi } from 'vitest';
import { fixturePolicy, fixtureSettings } from './ingestion/test-fixtures/jobicy-feed/settings.ts';
import { himalayasTestSettings } from './ingestion/test-fixtures/himalayas-feed/settings.ts';
import { createJsonLogger } from './logger.ts';
import {
  datasetId as fixtureDatasetId,
  example,
  reply,
} from './screening/test-fixtures/ranking-decisions/campaign.ts';
import tls from './screening/test-fixtures/ranking-decisions/synthetic-tls.json' with { type: 'json' };
import {
  applied,
  clearHealth,
  epoch,
  unchecked,
} from './screening/test-fixtures/source-ranking/records.ts';
import { BOOTSTRAP_OPERATION, defaultWait, runWorker } from './worker.ts';

const localEnv = {
  JOBSCOUT_ENV: 'local',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  CLOUD_RUN_TASK_INDEX: '0',
};

function captureLogs() {
  const lines: Record<string, unknown>[] = [];
  const logger = createJsonLogger(
    (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    () => new Date('2026-01-01T00:00:00.000Z'),
    { service: 'worker' },
  );
  return { lines, logger };
}

describe('runWorker', () => {
  it('runs the bootstrap operation, logs structured output and exits with 0', async () => {
    const { lines, logger } = captureLogs();
    let checked = 0;

    const exitCode = await runWorker({
      env: localEnv,
      logger,
      checkDatabase: () => {
        checked += 1;
        return Promise.resolve();
      },
    });

    expect(exitCode).toBe(0);
    expect(checked).toBe(1);
    expect(lines.map((line) => line.message)).toEqual([
      'Worker starting.',
      'Worker bootstrap completed.',
    ]);
    expect(lines[0]).toMatchObject({
      severity: 'INFO',
      service: 'worker',
      operation: BOOTSTRAP_OPERATION,
      cloudRunTaskIndex: '0',
      time: '2026-01-01T00:00:00.000Z',
    });
    expect(lines[1]).toMatchObject({ providerMode: 'offline', processedVacancies: 0 });
  });

  it('exits with 1 and does not touch the database when configuration is invalid', async () => {
    const { lines, logger } = captureLogs();
    let checked = 0;

    const exitCode = await runWorker({
      env: { ...localEnv, JOBSCOUT_ENV: 'production' },
      logger,
      checkDatabase: () => {
        checked += 1;
        return Promise.resolve();
      },
    });

    expect(exitCode).toBe(1);
    expect(checked).toBe(0);
    expect(lines.at(-1)).toMatchObject({ severity: 'ERROR', operation: BOOTSTRAP_OPERATION });
  });

  it('exits with 1 when the database check fails', async () => {
    const { lines, logger } = captureLogs();

    const exitCode = await runWorker({
      env: localEnv,
      logger,
      checkDatabase: () => Promise.reject(new Error('connection refused')),
    });

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toMatchObject({
      severity: 'ERROR',
      error: 'connection refused',
    });
  });

  it('executes end-to-end production pipeline and records non-sensitive run summary', async () => {
    const secretKey = 'sk-synthetic-secret-sentinel-do-not-leak';
    const profileSentinel = 'SYNTHETIC_PROFILE_PRIVATE_SENTINEL';
    const vacancySentinel = 'SYNTHETIC_VACANCY_BODY_SENTINEL';
    const prodEnv = {
      JOBSCOUT_ENV: 'production',
      JOBSCOUT_PROVIDER_MODE: 'live_integration',
      GOOGLE_CLOUD_PROJECT: 'job-scout-prod-eu',
      JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '10',
      JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '100000',
      GEMINI_API_KEY: secretKey,
      CLOUD_RUN_EXECUTION: 'worker-exec-001',
      CLOUD_RUN_TASK_INDEX: '0',
    };

    const profileWithSentinel = {
      ...example.profile,
      directions: {
        ...example.profile.directions,
        primary: example.profile.directions.primary.map((dir, index) =>
          index === 0 ? { ...dir, label: `${dir.label} ${profileSentinel}` } : dir,
        ),
      },
    };

    if (himalayasTestSettings.policy === null) {
      throw new Error('Expected Himalayas fixture policy');
    }

    const workerConfig = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-worker',
      profile: profileWithSentinel,
      sources: {
        jobicy: {
          enabled: true,
          settings: fixtureSettings,
          policy: fixturePolicy,
        },
        himalayas: {
          enabled: true,
          settings: himalayasTestSettings,
          policy: himalayasTestSettings.policy,
        },
      },
    };

    const candidateA = makeProductionCandidate('501', {
      title: 'Senior Backend Engineer',
      employerName: 'Acme Corp',
      description: `Build distributed Node.js APIs. ${vacancySentinel}`,
    });
    const duplicateOfA = makeProductionCandidate('502', {
      source: 'himalayas',
      title: 'Senior Backend Engineer',
      employerName: 'Acme Corp',
      description: `Build distributed Node.js APIs. ${vacancySentinel}`,
    });
    const candidateB = makeProductionCandidate('503', {
      title: 'Staff Platform Engineer',
      employerName: 'Beta Systems',
      description: `Design cloud infrastructure. ${vacancySentinel}`,
    });

    await withMockGeminiServer(
      (_attemptIndex, respond) => {
        respond(200, {}, reply());
      },
      async (port, caPem) => {
        const { lines, logger } = captureLogs();
        const memory = createMemoryDirectStore();
        const ingestedSources: string[] = [];
        const savedSummaries: Record<string, unknown>[] = [];
        const terminate = vi.fn(() => Promise.resolve());
        const liveTransport = {
          endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
          caPem,
          lookup: () => Promise.resolve([{ address: '127.0.0.1', family: 4 as const }]),
        };

        const exitCode = await runWorker({
          env: prodEnv,
          logger,
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '33333333-3333-4333-8333-333333333333',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(workerConfig),
            runSourceIngestion: ({ source }: { source: string }) => {
              ingestedSources.push(source);
              return Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: source === 'jobicy' ? 2 : 1,
              });
            },
            listActiveDatasetCandidates: () =>
              Promise.resolve([candidateA, duplicateOfA, candidateB]),
            directRankStore: memory.store,
            liveTransport,
            saveWorkerRunSummary: (summary: Record<string, unknown>) => {
              savedSummaries.push(summary);
              return Promise.resolve();
            },
            terminate,
          },
        });

        expect(exitCode).toBe(0);
        expect(ingestedSources).toEqual(['jobicy', 'himalayas']);
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(memory.locks.size).toBe(0);
        expect(savedSummaries).toHaveLength(1);
        expect(savedSummaries[0]).toMatchObject({
          runId: '33333333-3333-4333-8333-333333333333',
          datasetId: fixtureDatasetId,
          scopeId: 'prod-eu-worker',
          status: 'completed',
          sources: ['jobicy', 'himalayas'],
          deduplicatedCount: 2,
          rankedCount: 2,
          reusedCount: 0,
          unrankedCount: 0,
          interrupted: false,
          errorCode: null,
        });

        // INV-5: Zero leakage of secrets, profile text, or vacancy descriptions
        const serializedLogs = JSON.stringify(lines);
        const serializedSummary = JSON.stringify(savedSummaries[0]);
        for (const forbidden of [secretKey, profileSentinel, vacancySentinel]) {
          expect(serializedLogs).not.toContain(forbidden);
          expect(serializedSummary).not.toContain(forbidden);
        }

        // Concurrent lock contention skips ranking cleanly without corrupting state
        const lockedMemory = createMemoryDirectStore();
        lockedMemory.locks.set('prod-eu-worker', 'other-active-owner');
        const lockedSummaries: Record<string, unknown>[] = [];
        const lockedExit = await runWorker({
          env: prodEnv,
          logger: captureLogs().logger,
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '44444444-4444-4444-8444-444444444444',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(workerConfig),
            runSourceIngestion: () =>
              Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 1,
              }),
            listActiveDatasetCandidates: () => Promise.resolve([candidateA]),
            directRankStore: lockedMemory.store,
            liveTransport,
            saveWorkerRunSummary: (summary: Record<string, unknown>) => {
              lockedSummaries.push(summary);
              return Promise.resolve();
            },
            terminate: () => Promise.resolve(),
          },
        });
        expect(lockedExit).toBe(0);
        expect(lockedMemory.locks.get('prod-eu-worker')).toBe('other-active-owner');
        expect(lockedMemory.ranks.size).toBe(0);
        expect(lockedSummaries[0]).toMatchObject({
          rankedCount: 0,
          interrupted: false,
        });

        // Bounded by aiBudget.maxRequestsPerRun (1 request for 2 unique candidates)
        const budgetedMemory = createMemoryDirectStore();
        const budgetedSummaries: Record<string, unknown>[] = [];
        const budgetedExit = await runWorker({
          env: {
            ...prodEnv,
            JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '1',
          },
          logger: captureLogs().logger,
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '55555555-5555-4555-8555-555555555555',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(workerConfig),
            runSourceIngestion: () =>
              Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 2,
              }),
            listActiveDatasetCandidates: () => Promise.resolve([candidateA, candidateB]),
            directRankStore: budgetedMemory.store,
            liveTransport,
            saveWorkerRunSummary: (summary: Record<string, unknown>) => {
              budgetedSummaries.push(summary);
              return Promise.resolve();
            },
            terminate: () => Promise.resolve(),
          },
        });
        expect(budgetedExit).toBe(0);
        expect(budgetedMemory.usage.requests).toBeLessThanOrEqual(1);
        expect(budgetedSummaries[0]).toMatchObject({
          rankedCount: 1,
          unrankedCount: 1,
        });
      },
    );
  });

  it('fails closed on invalid production prerequisites and handles SIGTERM gracefully', async () => {
    const secretKey = 'sk-synthetic-sigterm-secret-sentinel';
    const baseProdEnv = {
      JOBSCOUT_ENV: 'production',
      JOBSCOUT_PROVIDER_MODE: 'live_integration',
      GOOGLE_CLOUD_PROJECT: 'job-scout-prod-eu',
      JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '10',
      JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '100000',
      GEMINI_API_KEY: secretKey,
    };

    const workerConfig = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-worker',
      profile: example.profile,
      sources: {
        jobicy: {
          enabled: true,
          settings: fixtureSettings,
          policy: fixturePolicy,
        },
      },
    };

    // 1. Missing GEMINI_API_KEY fails closed before touching Firestore or APIs
    for (const badKey of [undefined, '', '   ']) {
      const { lines, logger } = captureLogs();
      const checkDatabase = vi.fn(() => Promise.resolve());
      const runSourceIngestion = vi.fn();
      const exitCode = await runWorker({
        env: { ...baseProdEnv, GEMINI_API_KEY: badKey },
        logger,
        checkDatabase,
        production: {
          readWorkerJobConfig: vi.fn(),
          runSourceIngestion,
          listActiveDatasetCandidates: vi.fn(),
          directRankStore: createMemoryDirectStore().store,
          saveWorkerRunSummary: vi.fn(),
          terminate: vi.fn(() => Promise.resolve()),
        },
      });
      expect(exitCode).toBe(1);
      expect(checkDatabase).not.toHaveBeenCalled();
      expect(runSourceIngestion).not.toHaveBeenCalled();
      expect(lines.at(-1)).toMatchObject({ severity: 'ERROR' });
    }

    // 2. Missing workerConfig fails closed and closes Firestore
    {
      const { lines, logger } = captureLogs();
      const runSourceIngestion = vi.fn();
      const terminate = vi.fn(() => Promise.resolve());
      const exitCode = await runWorker({
        env: baseProdEnv,
        logger,
        checkDatabase: () => Promise.resolve(),
        production: {
          readWorkerJobConfig: () => Promise.resolve(null),
          runSourceIngestion,
          listActiveDatasetCandidates: vi.fn(),
          directRankStore: createMemoryDirectStore().store,
          saveWorkerRunSummary: vi.fn(),
          terminate,
        },
      });
      expect(exitCode).toBe(1);
      expect(runSourceIngestion).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(lines.at(-1)).toMatchObject({ severity: 'ERROR' });
      expect(JSON.stringify(lines)).not.toContain(secretKey);
    }

    // 3. Invalid workerConfig (schema rejection) fails closed without swallowing
    {
      const { lines, logger } = captureLogs();
      const runSourceIngestion = vi.fn();
      const terminate = vi.fn(() => Promise.resolve());
      const exitCode = await runWorker({
        env: baseProdEnv,
        logger,
        checkDatabase: () => Promise.resolve(),
        production: {
          readWorkerJobConfig: () => Promise.reject(new Error('Invalid workerConfig schema')),
          runSourceIngestion,
          listActiveDatasetCandidates: vi.fn(),
          directRankStore: createMemoryDirectStore().store,
          saveWorkerRunSummary: vi.fn(),
          terminate,
        },
      });
      expect(exitCode).toBe(1);
      expect(runSourceIngestion).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(lines.at(-1)).toMatchObject({ severity: 'ERROR' });
      expect(JSON.stringify(lines)).not.toContain(secretKey);
    }

    // 4. Unreachable Firestore fails closed before external API calls
    {
      const { lines, logger } = captureLogs();
      const runSourceIngestion = vi.fn();
      const exitCode = await runWorker({
        env: baseProdEnv,
        logger,
        checkDatabase: () => Promise.reject(new Error('Firestore unavailable')),
        production: {
          readWorkerJobConfig: vi.fn(),
          runSourceIngestion,
          listActiveDatasetCandidates: vi.fn(),
          directRankStore: createMemoryDirectStore().store,
          saveWorkerRunSummary: vi.fn(),
          terminate: vi.fn(() => Promise.resolve()),
        },
      });
      expect(exitCode).toBe(1);
      expect(runSourceIngestion).not.toHaveBeenCalled();
      expect(lines.at(-1)).toMatchObject({ severity: 'ERROR' });
    }

    // 5. Graceful SIGTERM aborts controller with 143, releases job lock, closes Firestore, and exits 143
    {
      const { lines, logger } = captureLogs();
      const controller = new AbortController();
      const memory = createMemoryDirectStore();
      const releaseSpy = vi.spyOn(memory.store, 'releaseJobLock');
      const originalReadDailyUsage = memory.store.readDailyUsage.bind(memory.store);
      vi.spyOn(memory.store, 'readDailyUsage').mockImplementation((input) => {
        // Abort after acquireJobLock has already succeeded inside runDirectRanking.
        controller.abort(143);
        return originalReadDailyUsage(input);
      });
      const terminate = vi.fn(() => Promise.resolve());
      const candidate = makeProductionCandidate('601', {
        title: 'Backend Engineer',
        employerName: 'Gamma Tech',
        description: 'Build reliable TypeScript services.',
      });

      const exitCode = await runWorker({
        env: baseProdEnv,
        logger,
        signal: controller.signal,
        now: () => 0,
        utcNow: () => epoch,
        wait: () => Promise.resolve(),
        createRunId: () => '66666666-6666-4666-8666-666666666666',
        checkDatabase: () => Promise.resolve(),
        production: {
          readWorkerJobConfig: () => Promise.resolve(workerConfig),
          runSourceIngestion: () =>
            Promise.resolve({
              kind: 'completed' as const,
              exitCode: 0 as const,
              fetchedCount: 1,
            }),
          listActiveDatasetCandidates: () => Promise.resolve([candidate]),
          directRankStore: memory.store,
          saveWorkerRunSummary: () => Promise.resolve(),
          terminate,
        },
      });

      expect(exitCode).toBe(143);
      expect(memory.getAcquiredCount()).toBe(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(memory.locks.size).toBe(0);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(lines)).not.toContain(secretKey);
    }
  });
});

function makeProductionCandidate(
  externalId: string,
  overrides: {
    source?: 'jobicy' | 'himalayas';
    title: string;
    employerName: string;
    description: string;
  },
): SourceRankingCandidate {
  const base = unchecked(externalId);
  const source = overrides.source ?? 'jobicy';
  const vacancy = {
    ...base,
    identity: {
      ...base.identity,
      source,
    },
    content: {
      ...base.content,
      title: overrides.title,
      employerName: overrides.employerName,
      description: {
        coverage: 'full_as_supplied' as const,
        format: 'text' as const,
        original: overrides.description,
        text: overrides.description,
      },
    },
  };
  return {
    vacancy,
    health: { ...clearHealth, source },
    authority: applied(vacancy),
  };
}

function createMemoryDirectStore(): {
  store: DirectRankStore;
  ranks: Map<string, DirectRankRecord>;
  locks: Map<string, string>;
  usage: { requests: number; tokens: number };
  getAcquiredCount: () => number;
} {
  const ranks = new Map<string, DirectRankRecord>();
  const locks = new Map<string, string>();
  const usage = { requests: 0, tokens: 0 };
  let acquiredCount = 0;

  const store: DirectRankStore = {
    acquireJobLock({ scopeId, ownerToken }) {
      const existing = locks.get(scopeId);
      if (existing && existing !== ownerToken) {
        return Promise.resolve(false);
      }
      locks.set(scopeId, ownerToken);
      acquiredCount += 1;
      return Promise.resolve(true);
    },
    releaseJobLock({ scopeId, ownerToken }) {
      if (locks.get(scopeId) === ownerToken) {
        locks.delete(scopeId);
      }
      return Promise.resolve();
    },
    readRank({ datasetId, recordId }) {
      return Promise.resolve(ranks.get(`${datasetId}:${recordId}`) ?? null);
    },
    saveRank(record) {
      ranks.set(`${record.datasetId}:${record.recordId}`, record);
      return Promise.resolve();
    },
    readDailyUsage() {
      return Promise.resolve({ ...usage });
    },
    recordDailyUsage({ requests, tokens }) {
      usage.requests += requests;
      usage.tokens += tokens;
      return Promise.resolve({ ...usage });
    },
  };

  return {
    store,
    ranks,
    locks,
    usage,
    getAcquiredCount: () => acquiredCount,
  };
}

describe('defaultWait', () => {
  it('re-sleeps after an early timer wakeup until the monotonic target is reached', async () => {
    let clockMs = 100;
    const delays: number[] = [];
    const sleepOnce = (delayMs: number) => {
      delays.push(delayMs);
      if (delays.length === 1) {
        // Simulate libuv/setTimeout waking up 0.4ms early.
        clockMs += delayMs - 0.4;
      } else {
        clockMs += delayMs;
      }
      return Promise.resolve();
    };

    await defaultWait(1_000, undefined, () => clockMs, sleepOnce);

    expect(clockMs).toBeGreaterThanOrEqual(1_100);
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBe(1_000);
    expect(delays[1]).toBeCloseTo(0.4, 5);
  });

  it('stops re-sleeping immediately when aborted', async () => {
    const controller = new AbortController();
    let calls = 0;
    await defaultWait(
      1_000,
      controller.signal,
      () => 0,
      () => {
        calls += 1;
        controller.abort();
        return Promise.resolve();
      },
    );
    expect(calls).toBe(1);
  });
});

async function withMockGeminiServer(
  handler: (
    attemptIndex: number,
    respond: (status: number, headers: Record<string, string>, body: string) => void,
  ) => void,
  run: (port: number, caPem: string) => Promise<void>,
) {
  const ca = new X509Certificate(Buffer.from(tls.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(Buffer.from(tls.syntheticServerCertDer, 'base64'));
  const key = createPrivateKey({
    key: Buffer.from(tls.syntheticServerKeyDer, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  let requestIndex = 0;
  const server = createServer(
    {
      cert: cert.toString(),
      key: key.export({ format: 'pem', type: 'pkcs8' }).toString(),
    },
    (req, res) => {
      req.resume();
      req.once('end', () => {
        const idx = ++requestIndex;
        handler(idx, (status, headers, body) => {
          res.writeHead(status, {
            'content-type': 'application/json',
            ...headers,
          });
          res.end(body);
        });
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address for mock Gemini server');
  }
  const { port } = address;
  try {
    await run(port, ca.toString());
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}
