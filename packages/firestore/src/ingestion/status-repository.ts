import {
  ingestionCountSchema,
  ingestionHashSchema,
  ingestionUuidSchema,
  sourceKeySchema,
  statusBatchIdSchema,
  statusMemberCheckSchema,
  type RecordId,
  type SourceKey,
  type StatusBatchId,
  type StatusMemberCheck,
} from '@job-scout/core';
import { operationCost, statusApplicationCost } from './command-resources.ts';
import {
  IngestionRepositoryError,
  type Lease,
  type StepCommit,
} from './contracts.ts';
import {
  readRun,
  readSource,
  validateLease,
  type ingestionDocuments,
} from './documents.ts';
import { leaseRecheck, requireOpen, verifyLease } from './fence.ts';
import { readActiveRun, requireSource, writeRun } from './run-repository.ts';
import { sourceProgress } from './run-state.ts';
import {
  scanStatusCandidates,
  statusEvidenceFingerprint,
  statusScanCost,
} from './status-candidates.ts';
import {
  matchesSlice,
  sameBatch,
  type StatusContext,
} from './status-context.ts';
import {
  checkWitness,
  fingerprintStep,
  proveWitness,
  stepResult,
} from './steps.ts';
import type { IngestionStorage } from './transaction.ts';
import { readVacancy } from './vacancy-write.ts';

type Documents = ReturnType<typeof ingestionDocuments>;
interface StatusDelta {
  appliedCount: number;
  pendingCount: number;
}

function recoveryEvidence(record: NonNullable<ReturnType<typeof readVacancy>>) {
  return statusEvidenceFingerprint(
    record.lastStatusAttemptAt,
    record.availability,
    record.statusPendingReason,
  );
}

function applyCheck(
  record: NonNullable<ReturnType<typeof readVacancy>>,
  check: StatusMemberCheck,
  now: string,
  attemptAt: string | null,
  responseUsable: boolean,
): NonNullable<ReturnType<typeof readVacancy>> {
  const update = {
    ...record,
    lastStatusAttemptAt: attemptAt ?? record.lastStatusAttemptAt,
  };
  if (check.kind === 'pending') {
    return { ...update, statusPendingReason: check.reason };
  }
  const { evidence } = check;
  const previous = record.availability;
  if (
    !responseUsable ||
    evidence.providerCheckedAt === null ||
    evidence.checkedAt === null ||
    evidence.checkedAt > now ||
    !evidence.reason.startsWith('jobicy_')
  ) {
    return { ...update, statusPendingReason: 'invalid_provider_time' as const };
  }
  if (
    previous.providerCheckedAt !== null &&
    evidence.providerCheckedAt <= previous.providerCheckedAt
  ) {
    if (
      evidence.providerCheckedAt === previous.providerCheckedAt &&
      evidence.state === previous.state
    ) {
      return { ...update, statusPendingReason: null };
    }
    return { ...update, statusPendingReason: 'out_of_order' as const };
  }
  return { ...update, availability: evidence, statusPendingReason: null };
}

export function createStatusOperations(
  storage: IngestionStorage,
  docs: Documents,
  context: StatusContext,
) {
  async function listStatusCandidates(source: SourceKey) {
    sourceKeySchema.parse(source);
    const candidates = await storage.inspect(
      operationCost(statusScanCost(source)),
      (_hold, read) =>
        scanStatusCandidates(docs, source, (query, limit) =>
          read(limit, () => query.limit(limit).get()),
        ),
    );
    return candidates.map(({ identity, firstSeenAt, lastStatusAttemptAt }) => ({
      identity,
      firstSeenAt,
      lastStatusAttemptAt,
    }));
  }

  async function commitStatus(input: {
    lease: Lease;
    batchId: StatusBatchId;
    sequence: number;
    checks: readonly StatusMemberCheck[];
  }): Promise<StepCommit<StatusDelta>> {
    let lease: Lease;
    let batchId: StatusBatchId;
    let sequence: number;
    let checks: readonly StatusMemberCheck[];
    try {
      lease = validateLease(input.lease);
      batchId = statusBatchIdSchema.parse(input.batchId);
      sequence = ingestionCountSchema.parse(input.sequence);
      if (
        batchId.source !== 'jobicy' ||
        input.checks.length < 1 ||
        input.checks.length > 25
      ) {
        return { kind: 'refused', reason: 'invalid_input' };
      }
      checks = input.checks.map((check) =>
        statusMemberCheckSchema.parse(check),
      );
    } catch {
      return { kind: 'refused', reason: 'invalid_input' };
    }
    const { runId, source } = batchId;
    const batch = context.batchFor(lease, batchId);
    if (batch === null) {
      return { kind: 'refused', reason: 'step_conflict' };
    }
    const fingerprint = fingerprintStep(
      lease,
      runId,
      source,
      sequence,
      'commit_status',
      [batchId.requestOrdinal, checks],
    );
    const evidence = new Map<RecordId, string | null>();
    const result = await storage.mutate<StepCommit<StatusDelta>>({
      reference: docs.runs.doc(runId),
      bucket: 'work',
      cost: statusApplicationCost(checks.length),
      useOpportunity: true,
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        evidence.clear();
        const { control, ref, run } = await readActiveRun(
          tx,
          docs,
          storage,
          lease,
          runId,
        );
        requireOpen(control);
        const { summary, progress } = sourceProgress(run);
        const replay = checkWitness(progress, sequence, fingerprint);
        if (replay?.operation === 'commit_status') {
          return { kind: 'replayed', delta: replay.result };
        }
        const { source: storedSource, ref: sourceRef } = await requireSource(
          tx,
          docs,
          control,
        );
        const marker = storedSource.statusApplication;
        const previous = progress.lastStep;
        if (
          marker.batch === null ||
          !sameBatch(marker.batch.id, batchId) ||
          progress.outstandingAttempt !== null ||
          !matchesSlice(batch.members, marker.batch.appliedCount, checks) ||
          (previous?.operation !== 'commit_attempt_receipt' &&
            previous?.operation !== 'commit_status')
        ) {
          throw new IngestionRepositoryError('step_conflict');
        }
        if (
          marker.batch.appliedCount === 0 &&
          (previous.operation !== 'commit_attempt_receipt' ||
            previous.attemptId.phase !== 'status' ||
            !sameBatch(previous.attemptId, batchId))
        ) {
          throw new IngestionRepositoryError('step_conflict');
        }
        // Later slices carry forward the classification of the committed receipt.
        const usable =
          previous.operation === 'commit_attempt_receipt'
            ? previous.receipt.outcome === 'json_body'
            : previous.responseUsable;
        const attempted =
          previous.operation === 'commit_attempt_receipt'
            ? previous.receipt.outcome !== 'not_dispatched' ||
              batch.previousAttemptPossiblyDispatched
            : previous.attempted;
        const now = storage.now();
        const attemptAt = attempted ? storedSource.status.lastAttemptAt : null;
        const delta = { appliedCount: 0, pendingCount: 0 };
        const counts = { openChecks: 0, closedChecks: 0, unknownChecks: 0 };
        const writes = [];
        for (const check of checks) {
          const vacancyRef = docs.vacancies.doc(check.recordId);
          const record = readVacancy(await tx.get(vacancyRef));
          if (record?.identity.source !== source) {
            throw new IngestionRepositoryError('unusable_record');
          }
          const next = applyCheck(record, check, now, attemptAt, usable);
          if (next.statusPendingReason !== null) {
            delta.pendingCount += 1;
            evidence.set(check.recordId, null);
          } else {
            delta.appliedCount += 1;
            const key = {
              open: 'openChecks',
              closed: 'closedChecks',
              unknown: 'unknownChecks',
            } as const;
            counts[key[next.availability.state]] += 1;
            evidence.set(check.recordId, recoveryEvidence(next));
          }
          writes.push({ vacancyRef, next });
        }
        verifyLease(control, lease, storage.now());
        for (const { vacancyRef, next } of writes) {
          tx.put(vacancyRef, next);
        }
        const accounted = marker.batch.appliedCount + checks.length;
        tx.put(sourceRef, {
          ...storedSource,
          statusApplication: {
            ...marker,
            batch:
              accounted === marker.batch.memberCount
                ? null
                : { ...marker.batch, appliedCount: accounted },
          },
        });
        writeRun(tx, ref, {
          ...run,
          sources: [
            {
              ...summary,
              openChecks: summary.openChecks + counts.openChecks,
              closedChecks: summary.closedChecks + counts.closedChecks,
              unknownChecks: summary.unknownChecks + counts.unknownChecks,
              pendingStatusCount: Math.max(
                0,
                summary.pendingStatusCount - delta.appliedCount,
              ),
            },
          ],
          progress: [
            {
              ...progress,
              lastStep: {
                operation: 'commit_status',
                sequence,
                payloadFingerprint: fingerprint,
                responseUsable: usable,
                attempted,
                result: delta,
              },
            },
          ],
        });
        return { kind: 'committed', delta };
      },
      prove(snapshot) {
        const proof = proveWitness(
          readRun(snapshot, lease.datasetId),
          lease,
          sequence,
          fingerprint,
        );
        if (
          proof.kind === 'replay' &&
          proof.witness.operation === 'commit_status'
        ) {
          return {
            kind: 'confirmed',
            result: { kind: 'replayed', delta: proof.witness.result },
          };
        }
        return proof.kind === 'next'
          ? { kind: 'absent' }
          : { kind: 'mismatch' };
      },
    });
    if (result.kind === 'confirmed' && evidence.size > 0) {
      const recovery = context.recoveryFor(lease, runId);
      for (const [id, value] of evidence) {
        recovery?.accounted.set(id, value);
      }
    }
    return stepResult(result);
  }

  async function finishStatusRecovery(input: {
    lease: Lease;
    source: SourceKey;
    runId: string;
    coveredIds: readonly RecordId[];
  }): Promise<{ kind: 'confirmed' | 'pending' | 'uncertain' }> {
    let lease: Lease;
    let runId: string;
    let covered: ReadonlySet<RecordId>;
    try {
      lease = validateLease(input.lease);
      runId = ingestionUuidSchema.parse(input.runId);
      if (input.source !== 'jobicy' || input.coveredIds.length > 2800) {
        return { kind: 'pending' };
      }
      covered = new Set(
        input.coveredIds.map((id) => ingestionHashSchema.parse(id)),
      );
    } catch {
      return { kind: 'pending' };
    }
    const recovery = context.recoveryFor(lease, runId);
    const retained = recovery?.retained ?? new Set<RecordId>();
    if (
      covered.size !== retained.size ||
      [...retained].some((id) => !covered.has(id))
    ) {
      return { kind: 'pending' };
    }
    interface Result {
      kind: 'confirmed' | 'pending';
    }
    const sourceRef = docs.source('jobicy');
    const result = await storage.mutate<Result>({
      reference: sourceRef,
      bucket: 'work',
      cost: operationCost(10 + 2 * statusScanCost('jobicy'), 2),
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
        const { source } = await requireSource(tx, docs, control);
        if (!source.statusApplication.recoveryRequired) {
          return { kind: 'confirmed' };
        }
        if (
          (source.statusApplication.batch !== null &&
            (source.retainedCount !== 0 ||
              source.statusApplication.batch.id.runId === runId)) ||
          source.retryReceiptUncertain !== null ||
          sourceProgress(run).progress.outstandingAttempt !== null
        ) {
          return { kind: 'pending' };
        }
        const current = await scanStatusCandidates(
          docs,
          'jobicy',
          (query, limit) => tx.query(query, limit),
          true,
        );
        if (current.length !== source.retainedCount) {
          return { kind: 'pending' };
        }
        for (const {
          identity: { recordId },
          evidence,
        } of current) {
          const fingerprint = recovery?.accounted.get(recordId);
          if (
            !retained.has(recordId) ||
            typeof fingerprint !== 'string' ||
            evidence !== fingerprint
          ) {
            return { kind: 'pending' };
          }
        }
        verifyLease(control, lease, storage.now());
        tx.put(sourceRef, {
          ...source,
          statusApplication: { batch: null, recoveryRequired: false },
        });
        return { kind: 'confirmed' };
      },
      prove(snapshot, attempted) {
        const current = readSource(snapshot, 'jobicy');
        if (
          attempted?.kind === 'confirmed' &&
          current?.statusApplication.recoveryRequired === false
        ) {
          return { kind: 'confirmed', result: attempted };
        }
        return { kind: 'mismatch' };
      },
    });
    if (result.kind === 'confirmed') {
      return result.result;
    }
    return { kind: result.kind === 'uncertain' ? 'uncertain' : 'pending' };
  }

  return { listStatusCandidates, commitStatus, finishStatusRecovery };
}
