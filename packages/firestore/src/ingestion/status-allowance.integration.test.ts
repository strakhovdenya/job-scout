import { expect, it } from 'vitest';
import {
  createFirestore,
  createIngestionRepository,
  resetEmulatorDatabase,
} from '../index.ts';
import { withFixtureTarget } from './test-fixtures/fixture-target.ts';
import {
  datasetId,
  firstRunId,
  fixtureObservation,
  instant,
  leaseToken,
  noFetched,
  runSeed,
} from './test-fixtures/run-documents.ts';
import { fixtureCommand } from './test-fixtures/transaction-io.ts';

it('charges 56 status reservations and refuses a subsequent attempt', async () => {
  await withFixtureTarget(process.env, async (config) => {
    const db = createFirestore(config);
    try {
      await resetEmulatorDatabase(config);
      const repository = createIngestionRepository(db, {
        now: () => instant,
        elapsedMs: () => 0,
        createDatasetId: () => datasetId,
        command: fixtureCommand(),
      });
      const claim = await repository.acquireLease(leaseToken);
      if (!claim.ok) {
        throw new Error(claim.reason);
      }
      const { lease } = claim;
      expect(await repository.startRun(lease, runSeed())).toMatchObject({
        kind: 'started',
      });
      const observations = Array.from({ length: 28 }, (_, index) =>
        fixtureObservation(firstRunId, String(index + 17)),
      );
      for (const [sequence, items] of [
        observations.slice(0, 20),
        observations.slice(20),
      ].entries()) {
        expect(
          await repository.commitObservations({
            lease,
            runId: firstRunId,
            source: 'jobicy',
            sequence,
            observations: items,
            fetchedDelta: noFetched,
          }),
        ).toMatchObject({ kind: 'committed' });
      }

      let sequence = 2;
      for (const [
        requestOrdinal,
        {
          identity: { recordId },
        },
      ] of observations.entries()) {
        const batchId = {
          runId: firstRunId,
          source: 'jobicy' as const,
          requestOrdinal,
        };
        for (const attemptNumber of [1, 2] as const) {
          const reservation = await repository.reserveAttempt(
            {
              ...batchId,
              lease,
              sequence,
              phase: 'status',
              attemptNumber,
              maxBodyBytes: 16,
              statusMemberCount: 1,
            },
            { lease, batchId, requestedRecordIds: [recordId] },
          );
          if (!reservation.ok) {
            throw new Error(reservation.reason);
          }
          sequence += 1;
          expect(
            await repository.commitAttemptReceipt({
              lease,
              attemptId: reservation.attemptId,
              sequence,
              receipt: {
                outcome: attemptNumber === 1 ? 'http_error' : 'json_body',
                failure: null,
                status: attemptNumber === 1 ? 503 : 200,
                bytesRead: 4,
                retryNotBefore: null,
              },
            }),
          ).toMatchObject({ kind: 'committed' });
          sequence += 1;
        }
        expect(
          await repository.commitStatus({
            lease,
            batchId,
            sequence,
            checks: [
              {
                recordId,
                kind: 'evidence',
                evidence: {
                  state: 'unknown',
                  reason: 'jobicy_unknown',
                  checkedAt: instant,
                  providerCheckedAt: instant,
                },
              },
            ],
          }),
        ).toMatchObject({ kind: 'committed', delta: { appliedCount: 1 } });
        sequence += 1;
      }
      const next = {
        runId: firstRunId,
        source: 'jobicy' as const,
        requestOrdinal: 28,
      };
      expect(
        await repository.reserveAttempt(
          {
            ...next,
            lease,
            sequence,
            phase: 'status',
            attemptNumber: 1,
            maxBodyBytes: 16,
            statusMemberCount: 1,
          },
          {
            lease,
            batchId: next,
            requestedRecordIds: [fixtureObservation().identity.recordId],
          },
        ),
      ).toEqual({ ok: false, reason: 'attempt_cap' });
      expect(
        (await db.doc(`ingestionRuns/${firstRunId}`).get()).get('sources'),
      ).toMatchObject([
        {
          statusAttempts: 56,
          statusBytes: 224,
          retryAttempts: 28,
          unknownChecks: 28,
          feedAttempts: 0,
        },
      ]);
    } finally {
      try {
        await resetEmulatorDatabase(config);
      } finally {
        await db.terminate();
      }
    }
  });
}, 90_000);
