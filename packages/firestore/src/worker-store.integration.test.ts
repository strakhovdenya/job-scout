import { readFileSync } from 'node:fs';
import type { Firestore } from '@google-cloud/firestore';
import {
  candidateProfileSchema,
  loadRuntimeConfig,
  type RuntimeConfig,
  type SourcePolicy,
  type SourceSettings,
} from '@job-scout/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionRepository,
  listActiveDatasetCandidates,
  readWorkerJobConfig,
  resetEmulatorDatabase,
  saveWorkerRunSummary,
} from './index.ts';
import {
  datasetId,
  firstRunId,
  fixtureObservation,
  instant,
  leaseToken,
  noFetched,
  runSeed,
  successfulFinish,
} from './ingestion/test-fixtures/run-documents.ts';
import { fixtureCommand } from './ingestion/test-fixtures/transaction-io.ts';

function loadSyntheticProfile() {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL(
        '../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  if (typeof raw !== 'object' || raw === null || !('profile' in raw)) {
    throw new Error('Expected profile field in ranking example fixture');
  }
  return candidateProfileSchema.parse(raw.profile);
}

const syntheticProfile = loadSyntheticProfile();

const validJobicyPolicy: SourcePolicy = {
  source: 'jobicy',
  revision: 'jobicy-emulator-policy-v1',
  references: [
    'https://jobicy.com/terms-and-conditions',
    'https://jobicy.com/jobs-rss-feed',
  ],
  verifiedOn: '2026-12-01',
  validUntil: '2027-06-01T00:00:00.000Z',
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
};

const validJobicySettings: Extract<SourceSettings, { source: 'jobicy' }> = {
  source: 'jobicy',
  enabled: true,
  policy: validJobicyPolicy,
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
    maxStatusAttempts: 56,
    maxAttempts: 60,
    maxFeedBodyBytes: 4 * 1024 ** 2,
    maxStatusBodyBytes: 32 * 1024,
    maxFeedBytes: 16 * 1024 ** 2,
    maxStatusBytes: 1.75 * 1024 ** 2,
    maxBytes: 17.75 * 1024 ** 2,
    maxElapsedMs: 210_000,
    feedElapsedMs: 30_000,
    attemptTimeoutMs: 10_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

const validWorkerConfig = {
  schemaVersion: 1 as const,
  datasetId,
  scopeId: 'prod-eu-worker',
  profile: syntheticProfile,
  sources: {
    jobicy: {
      enabled: true,
      settings: validJobicySettings,
      policy: validJobicyPolicy,
    },
  },
};

let config: RuntimeConfig;
let db: Firestore;

beforeAll(async () => {
  config = loadRuntimeConfig(process.env);
  expect(config.environment).toBe('test');
  db = createFirestore(config);
  await checkFirestoreConnectivity(db);
});

beforeEach(async () => {
  await resetEmulatorDatabase(config);
});

afterAll(async () => {
  await resetEmulatorDatabase(config);
  await db.terminate();
});

async function seedIngestedVacancy(targetDb: Firestore) {
  const repository = createIngestionRepository(targetDb, {
    now: () => instant,
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: fixtureCommand(),
  });
  const acquired = await repository.acquireLease(leaseToken);
  if (!acquired.ok) {
    throw new Error(`Expected lease acquisition, got ${acquired.reason}`);
  }
  const started = await repository.startRun(acquired.lease, runSeed());
  if (started.kind !== 'started') {
    throw new Error(`Expected started run, got ${started.kind}`);
  }
  const observation = fixtureObservation();
  const committed = await repository.commitObservations({
    lease: acquired.lease,
    runId: firstRunId,
    source: 'jobicy',
    sequence: 0,
    fetchedDelta: {
      ...noFetched,
      pages: 1,
      recordsReturned: 1,
      validatedFeedObservations: 1,
    },
    observations: [observation],
  });
  if (committed.kind !== 'committed') {
    throw new Error(`Expected committed observation, got ${committed.kind}`);
  }
  await repository.finishRun(acquired.lease, firstRunId, successfulFinish);
  await repository.releaseLease(acquired.lease);
  return observation;
}

describe('Firestore worker store integration', () => {
  it('reads worker config, lists dataset candidates, and persists run summaries', async () => {
    // 1. Missing workerConfig/active returns null
    await expect(readWorkerJobConfig(db)).resolves.toBeNull();

    // 2. Valid workerConfig/active round-trips cleanly
    await db.collection('workerConfig').doc('active').set(validWorkerConfig);
    const loadedConfig = await readWorkerJobConfig(db);
    expect(loadedConfig).toEqual(validWorkerConfig);

    // 3. Malformed workerConfig doc and traversal doc IDs fail closed (rejects)
    await db
      .collection('workerConfig')
      .doc('malformed')
      .set({
        ...validWorkerConfig,
        datasetId: 'not-a-valid-uuid',
        sources: {},
      });
    await expect(readWorkerJobConfig(db, 'malformed')).rejects.toThrow();
    await expect(readWorkerJobConfig(db, '../other')).rejects.toThrow();
    await expect(readWorkerJobConfig(db, 'active/sub')).rejects.toThrow();

    // 4. listActiveDatasetCandidates reads ingested vacancies by datasetId
    //    without requiring emulator-only ScreeningTarget or composite indexes
    const seededObservation = await seedIngestedVacancy(db);
    const candidates = await listActiveDatasetCandidates(db, datasetId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.vacancy.identity.recordId).toBe(
      seededObservation.identity.recordId,
    );
    expect(candidates[0]?.vacancy.identity.source).toBe('jobicy');
    expect(candidates[0]?.health.source).toBe('jobicy');

    // Different datasetId yields an empty list
    const otherDatasetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await expect(
      listActiveDatasetCandidates(db, otherDatasetId),
    ).resolves.toEqual([]);

    // 5. saveWorkerRunSummary persists and round-trips workerRuns/<runId>
    const runSummary = {
      runId: '22222222-2222-4222-8222-222222222222',
      datasetId,
      scopeId: 'prod-eu-worker',
      startedAt: '2026-12-25T10:00:00.000Z',
      endedAt: '2026-12-25T10:02:00.000Z',
      status: 'completed' as const,
      sources: ['jobicy'] as const,
      fetchedCount: 1,
      deduplicatedCount: 1,
      rankedCount: 1,
      reusedCount: 0,
      unrankedCount: 0,
      verdictCounts: {
        apply: 1,
        maybe: 0,
        skip: 0,
      },
      interrupted: false,
      errorCode: null,
    };
    await saveWorkerRunSummary(db, runSummary);

    const storedSnap = await db
      .collection('workerRuns')
      .doc(runSummary.runId)
      .get();
    expect(storedSnap.exists).toBe(true);
    expect(storedSnap.data()).toEqual(runSummary);

    // Malformed summary fails closed on write
    await expect(
      saveWorkerRunSummary(db, {
        ...runSummary,
        runId: 'bad-run-id',
        fetchedCount: -5,
      }),
    ).rejects.toThrow();
  });
});
