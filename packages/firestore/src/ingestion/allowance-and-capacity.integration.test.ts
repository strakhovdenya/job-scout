import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFirestore } from '../client.ts';
import { resetEmulatorDatabase } from '../emulator.ts';
import { createIngestionRepository, type Lease } from './repository.ts';
import { withFixtureTarget } from './test-fixtures/fixture-target.ts';
import {
  datasetId,
  firstRunId,
  fixtureObservation,
  instant,
  leaseToken,
  noFetched,
  runSeed,
  runningSource,
} from './test-fixtures/run-documents.ts';
import {
  fixtureCommand,
  transactionFaults,
} from './test-fixtures/transaction-io.ts';

let clients:
  | {
      db: ReturnType<typeof createFirestore>;
      verifier: ReturnType<typeof createFirestore>;
    }
  | undefined;

beforeEach(async () => {
  await withFixtureTarget(process.env, async (config) => {
    clients = {
      db: createFirestore(config),
      verifier: createFirestore(config),
    };
    await resetEmulatorDatabase(config);
  });
});

afterEach(async () => {
  const opened = clients;
  clients = undefined;
  if (opened === undefined) {
    return;
  }
  await withFixtureTarget(process.env, async (config) => {
    try {
      await resetEmulatorDatabase(config);
    } finally {
      await Promise.all([opened.db.terminate(), opened.verifier.terminate()]);
    }
  });
});

async function open() {
  if (clients === undefined) {
    throw new Error('Missing verified fixture clients');
  }
  const { db, verifier } = clients;
  const command = fixtureCommand();
  const faults = transactionFaults(db);
  const repository = createIngestionRepository(
    db,
    {
      now: () => instant,
      elapsedMs: () => 0,
      createDatasetId: () => datasetId,
      command,
    },
    faults.seam,
  );
  const result = await repository.acquireLease(leaseToken);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return { repository, lease: result.lease, verifier, command, faults };
}

function observationStep(lease: Lease, sequence: number, ...ids: string[]) {
  return {
    lease,
    runId: firstRunId,
    source: 'jobicy' as const,
    sequence,
    fetchedDelta: noFetched,
    observations: ids.map((id) => fixtureObservation(firstRunId, id)),
  };
}

it('defers new records at capacity and still accepts existing records', async () => {
  const { lease, repository, verifier } = await open();
  const effectiveSettings = runningSource.effectiveSettings;
  if (effectiveSettings.snapshot === null) {
    throw new Error('Missing fixture settings');
  }
  const seed = runSeed();
  await expect(
    repository.startRun(lease, {
      ...seed,
      sources: [
        {
          ...runningSource,
          effectiveSettings: {
            ...effectiveSettings,
            snapshot: {
              ...effectiveSettings.snapshot,
              budgets: {
                ...effectiveSettings.snapshot.budgets,
                maxRetainedRecords: 1,
              },
            },
          },
        },
      ],
    }),
  ).resolves.toMatchObject({ kind: 'started' });
  await expect(
    repository.commitObservations(observationStep(lease, 0, '17', '18')),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { capacityDeferredRecords: 1, committed: { newRecords: 1 } },
  });
  await expect(
    repository.commitObservations(observationStep(lease, 1, '17')),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { capacityDeferredRecords: 0, committed: { unchangedRecords: 1 } },
  });
  const documents = await verifier.collection('ingestionVacancies').get();
  expect(documents.docs.map(({ id }) => id)).toEqual([
    fixtureObservation().identity.recordId,
  ]);
  expect(
    (await verifier.doc('ingestionSources/jobicy').get()).get('retainedCount'),
  ).toBe(1);
  expect(
    (await verifier.doc('ingestionControl/worker').get()).get(
      'retainedCounts.jobicy',
    ),
  ).toBe(1);
  expect(
    (await verifier.doc(`ingestionRuns/${firstRunId}`).get()).get('sources'),
  ).toMatchObject([
    { pendingStatusCount: 1, deferredFeedCount: 1, unchangedRecords: 1 },
  ]);
});

it('charges both SDK callback attempts and exact readback against one operation hold', async () => {
  const { repository, lease, verifier, command, faults } = await open();
  await repository.startRun(lease, runSeed());
  const reservation = await repository.reserveAttempt({
    lease,
    runId: firstRunId,
    source: 'jobicy',
    phase: 'feed',
    attemptNumber: 1,
    requestOrdinal: 0,
    sequence: 0,
    maxBodyBytes: 512,
    statusMemberCount: null,
  });
  if (!reservation.ok) {
    throw new Error(reservation.reason);
  }
  const chargedBefore = { ...command.charged };
  const reservationsBefore = command.reservations.length;
  faults.enable('abort_callback', 'lose_ack');
  const retryNotBefore = '2026-11-30T10:00:06.250Z';
  const result = await repository.commitAttemptReceipt({
    lease,
    attemptId: reservation.attemptId,
    sequence: 1,
    receipt: {
      outcome: 'failed',
      failure: 'transport',
      status: 503,
      bytesRead: 7,
      retryNotBefore,
    },
  });
  expect(result).toMatchObject({ delta: { feedBytes: 7, retryNotBefore } });
  expect(command.reservations.slice(reservationsBefore)).toHaveLength(1);
  expect(command.charged).toEqual({
    reads: chargedBefore.reads + 8,
    writes: chargedBefore.writes + 4,
    deletes: chargedBefore.deletes,
  });
  expect(command.reserved).toEqual({ reads: 0, writes: 0, deletes: 0 });
  const health = await verifier.doc('ingestionSources/jobicy').get();
  expect(health.get('collection.retryNotBefore')).toBe(retryNotBefore);
  expect(
    (await verifier.doc(`ingestionRuns/${firstRunId}`).get()).get('sources'),
  ).toMatchObject([{ feedAttempts: 1, feedBytes: 7 }]);
});
