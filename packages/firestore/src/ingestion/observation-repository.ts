import type { DocumentReference } from '@google-cloud/firestore';
import {
  fetchedDeltaSchema,
  ingestionCountSchema,
  ingestionUuidSchema,
  vacancyObservationSchema,
  type CommittedDelta,
  type FetchedDelta,
  type VacancyObservation,
} from '@job-scout/core';
import { observationCost } from './command-resources.ts';
import {
  IngestionRepositoryError,
  type CommitObservationsInput,
  type ObservationCommit,
  type ObservationDelta,
} from './contracts.ts';
import {
  exactFields,
  readRun,
  validateLease,
  type ingestionDocuments,
} from './documents.ts';
import { leaseRecheck, requireOpen, verifyLease } from './fence.ts';
import {
  readActiveRun,
  requireSource,
  sourceGate,
  writeRun,
} from './run-repository.ts';
import { sourceProgress } from './run-state.ts';
import {
  checkWitness,
  fingerprintStep,
  proveWitness,
  stepResult,
} from './steps.ts';
import type { IngestionStorage } from './transaction.ts';
import {
  readVacancy,
  updateVacancy,
  validateVacancyWrite,
} from './vacancy-write.ts';

export function createObservationOperations(
  storage: IngestionStorage,
  docs: ReturnType<typeof ingestionDocuments>,
) {
  async function commitObservations(
    input: CommitObservationsInput,
  ): Promise<ObservationCommit> {
    let lease;
    let runId: string;
    let sequence: number;
    let fetched: FetchedDelta;
    const observations: VacancyObservation[] = [];
    try {
      exactFields(input, [
        'lease',
        'runId',
        'source',
        'sequence',
        'observations',
        'fetchedDelta',
      ]);
      lease = validateLease(input.lease);
      runId = ingestionUuidSchema.parse(input.runId);
      sequence = ingestionCountSchema.parse(input.sequence);
      fetched = fetchedDeltaSchema.parse(input.fetchedDelta);
      if (
        !Array.isArray(input.observations) ||
        input.observations.length > 20 ||
        (input.observations.length > 0 &&
          Object.values(fetched).some((value) => value !== 0))
      ) {
        throw new Error('Invalid observation batch');
      }
      const ids = new Set<string>();
      for (const raw of input.observations) {
        const item = vacancyObservationSchema.parse(raw);
        if (
          item.identity.source !== input.source ||
          item.origin.runId !== runId ||
          ids.has(item.identity.recordId)
        ) {
          throw new Error('Invalid observation identity');
        }
        ids.add(item.identity.recordId);
        observations.push(item);
      }
    } catch {
      return { kind: 'refused', reason: 'invalid_input' };
    }
    const ref = docs.runs.doc(runId);
    const {
      pages,
      recordsReturned,
      validatedFeedObservations,
      invalidItems,
      repeatItems,
    } = fetched;
    const sourceKey = input.source;
    const fingerprint = fingerprintStep(
      lease,
      runId,
      sourceKey,
      sequence,
      'commit_observations',
      [
        observations,
        [
          pages,
          recordsReturned,
          validatedFeedObservations,
          invalidItems,
          repeatItems,
        ],
      ],
    );
    const result = await storage.mutate<ObservationCommit>({
      reference: ref,
      bucket: 'work',
      cost: observationCost(observations.length),
      useOpportunity: true,
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        const { control, run } = await readActiveRun(
          tx,
          docs,
          storage,
          lease,
          runId,
        );
        requireOpen(control);
        const { summary, progress } = sourceProgress(run);
        const replay = checkWitness(progress, sequence, fingerprint);
        if (replay?.operation === 'commit_observations') {
          return { kind: 'replayed', delta: replay.result };
        }
        if (progress.outstandingAttempt !== null) {
          throw new IngestionRepositoryError('step_conflict');
        }
        const { source, ref: sourceRef } = await requireSource(
          tx,
          docs,
          control,
          sourceKey,
        );
        const now = storage.now();
        sourceGate(source, run, 'feed', now);
        const capacity =
          summary.effectiveSettings.snapshot?.budgets.maxRetainedRecords ?? 0;
        let retained = source.retainedCount;
        const committed: CommittedDelta = {
          newRecords: 0,
          modifiedRecords: 0,
          unchangedRecords: 0,
          dateOnlyRecords: 0,
          duplicatePairs: 0,
          openChecks: 0,
          closedChecks: 0,
          unknownChecks: 0,
        };
        let capacityDeferredRecords = 0;
        const writes: {
          ref: DocumentReference;
          record: ReturnType<typeof updateVacancy>['record'];
        }[] = [];
        for (const item of observations) {
          if (
            item.observedAt > now ||
            item.origin.policyRevision !==
              summary.effectiveSettings.policyRevision
          ) {
            throw new IngestionRepositoryError('invalid_input');
          }
          const ref = docs.vacancies.doc(item.identity.recordId);
          const prior = readVacancy(await tx.get(ref));
          if (prior === null && retained >= capacity) {
            capacityDeferredRecords += 1;
            continue;
          }
          const { record, change } = updateVacancy(prior, item);
          validateVacancyWrite(record);
          writes.push({ ref, record });
          committed[change] += 1;
          retained += Number(change === 'newRecords');
        }
        const checkedAt = storage.now();
        verifyLease(control, lease, checkedAt);
        sourceGate(source, run, 'feed', checkedAt);
        const delta: ObservationDelta = {
          fetched,
          committed,
          capacityDeferredRecords,
        };
        writeRun(tx, ref, {
          ...run,
          sources: [
            {
              ...summary,
              pages: summary.pages + pages,
              recordsReturned: summary.recordsReturned + recordsReturned,
              validatedFeedObservations:
                summary.validatedFeedObservations + validatedFeedObservations,
              invalidItems: summary.invalidItems + invalidItems,
              repeatItems: summary.repeatItems + repeatItems,
              newRecords: summary.newRecords + committed.newRecords,
              modifiedRecords:
                summary.modifiedRecords + committed.modifiedRecords,
              unchangedRecords:
                summary.unchangedRecords + committed.unchangedRecords,
              dateOnlyRecords:
                summary.dateOnlyRecords + committed.dateOnlyRecords,
              pendingStatusCount: retained,
              deferredFeedCount:
                (summary.deferredFeedCount ?? 0) + capacityDeferredRecords,
            },
          ],
          progress: [
            {
              ...progress,
              lastStep: {
                operation: 'commit_observations',
                sequence,
                payloadFingerprint: fingerprint,
                result: delta,
              },
            },
          ],
        });
        if (retained !== source.retainedCount) {
          tx.put(sourceRef, { ...source, retainedCount: retained });
          tx.put(docs.control, {
            ...control,
            retainedCounts: {
              ...control.retainedCounts,
              [sourceKey]: retained,
            },
          });
        }
        for (const { ref, record } of writes) {
          tx.put(ref, record);
        }
        return { kind: 'committed', delta };
      },
      prove(snapshot) {
        const step = proveWitness(
          readRun(snapshot, lease.datasetId),
          lease,
          sequence,
          fingerprint,
        );
        if (
          step.kind === 'replay' &&
          step.witness.operation === 'commit_observations'
        ) {
          return {
            kind: 'confirmed',
            result: { kind: 'replayed', delta: step.witness.result },
          };
        }
        return step.kind === 'next' ? { kind: 'absent' } : { kind: 'mismatch' };
      },
    });
    return stepResult(result);
  }
  return { commitObservations };
}
