import {
  attemptIdSchema,
  attemptReceiptSchema,
  ingestionCountSchema,
  ingestionHashSchema,
  statusBatchIdSchema,
  type AttemptId,
  type AttemptReceipt,
  type HealthTrack,
  type SourceRunResult,
  type StatusApplication,
} from '@job-scout/core';
import {
  ATTEMPT_ADMISSION_COST,
  operationCost,
  RECEIPT_COST,
  RESERVE_ATTEMPT_COST,
} from './command-resources.ts';
import {
  IngestionRepositoryError,
  type Admission,
  type AttemptAdmissionInput,
  type AttemptReceiptCommit,
  type AttemptReservation,
  type AttemptReserved,
  type CommitAttemptReceiptInput,
  type ReceiptDelta,
  type ReserveAttemptInput,
  type StatusBatchContext,
} from './contracts.ts';
import {
  exactFields,
  readControl,
  readRun,
  readSource,
  sameAttempt,
  sameFence,
  validateLease,
  type Progress,
  type StoredSource,
  type ingestionDocuments,
} from './documents.ts';
import {
  leaseRecheck,
  mutationReason,
  requireOpen,
  verifyLease,
} from './fence.ts';
import {
  readActiveRun,
  requireSource,
  sourceGate,
  writeRun,
} from './run-repository.ts';
import { sourceProgress } from './run-state.ts';
import {
  attemptIdentity,
  checkWitness,
  fingerprintStep,
  proveWitness,
  receiptFingerprint,
  stepResult,
} from './steps.ts';
import type { IngestionStorage } from './transaction.ts';

type Documents = ReturnType<typeof ingestionDocuments>;
const invalidInput = { ok: false, reason: 'invalid_input' } as const;

function isStatusUnsupported(
  source: AttemptId['source'],
  phase: AttemptId['phase'],
): boolean {
  return (
    (source === 'himalayas' ||
      source === 'greenhouse' ||
      source === 'ashby' ||
      source === 'lever') &&
    phase === 'status'
  );
}

function validateContext(
  input: ReserveAttemptInput,
  context: StatusBatchContext | undefined,
): readonly string[] | null {
  if (input.phase === 'feed' && context === undefined) {
    return null;
  }
  if (input.phase !== 'status' || context === undefined) {
    throw new IngestionRepositoryError('invalid_input');
  }
  const fields = exactFields(context, [
    'lease',
    'batchId',
    'requestedRecordIds',
  ]);
  const lease = validateLease(context.lease);
  const { batchId } = context;
  const { requestedRecordIds } = fields;
  if (
    !sameFence(input.lease, lease) ||
    input.lease.expiresAt !== lease.expiresAt ||
    !statusBatchIdSchema.safeParse(batchId).success ||
    batchId.runId !== input.runId ||
    batchId.requestOrdinal !== input.requestOrdinal ||
    batchId.source !== input.source ||
    !Array.isArray(requestedRecordIds) ||
    requestedRecordIds.length !== input.statusMemberCount ||
    new Set(requestedRecordIds).size !== requestedRecordIds.length
  ) {
    throw new IngestionRepositoryError('invalid_input');
  }
  const ids: readonly unknown[] = requestedRecordIds;
  return ids.map((id) => ingestionHashSchema.parse(id));
}

function eligibleReceipt(receipt: AttemptReceipt): boolean {
  if (receipt.failure !== null && receipt.failure !== 'transport') {
    return false;
  }
  if (
    receipt.status === null ||
    (receipt.status >= 200 && receipt.status < 300)
  ) {
    return receipt.failure === 'transport';
  }
  return [429, 502, 503, 504].includes(receipt.status);
}

function checkReservation(
  summary: SourceRunResult,
  progress: Progress,
  attempt: AttemptId,
  body: number,
) {
  const {
    effectiveSettings,
    feedAttempts,
    statusAttempts,
    retryAttempts,
    feedBytes,
    statusBytes,
  } = summary;
  const budgets = effectiveSettings.snapshot?.budgets;
  if (budgets === undefined || progress.outstandingAttempt !== null) {
    throw new IngestionRepositoryError('step_conflict');
  }
  const isFeed = attempt.phase === 'feed';
  const phaseAttempts = isFeed ? feedAttempts : statusAttempts;
  const phaseCap = isFeed ? budgets.maxFeedAttempts : budgets.maxStatusAttempts;
  if (
    phaseAttempts >= phaseCap ||
    feedAttempts + statusAttempts >= budgets.maxAttempts
  ) {
    throw new IngestionRepositoryError('attempt_cap');
  }
  const phaseBody = isFeed
    ? budgets.maxFeedBodyBytes
    : budgets.maxStatusBodyBytes;
  const phaseRemaining = isFeed
    ? budgets.maxFeedBytes - feedBytes
    : budgets.maxStatusBytes - statusBytes;
  if (
    body >
    Math.min(
      phaseBody,
      phaseRemaining,
      budgets.maxBytes - feedBytes - statusBytes,
    )
  ) {
    throw new IngestionRepositoryError('byte_cap');
  }
  if (attempt.attemptNumber === 1) {
    if (
      attempt.requestOrdinal !==
      feedAttempts + statusAttempts - retryAttempts
    ) {
      throw new IngestionRepositoryError('step_conflict');
    }
    return null;
  }
  const last = progress.lastStep;
  if (
    last?.operation !== 'commit_attempt_receipt' ||
    !sameAttempt(last.attemptId, { ...attempt, attemptNumber: 1 }) ||
    !eligibleReceipt(last.receipt)
  ) {
    throw new IngestionRepositoryError('step_conflict');
  }
  return last.receipt;
}

function laterWait(
  current: string | null,
  candidate: string | null,
): string | null {
  if (current !== null && (candidate === null || current >= candidate)) {
    return current;
  }
  return candidate;
}

function receiptHealth(
  source: StoredSource,
  attempt: AttemptId,
  receipt: AttemptReceipt,
): {
  source: StoredSource;
  delta: ReceiptDelta;
} {
  const track = attempt.phase === 'feed' ? 'collection' : 'status';
  const retryNotBefore = laterWait(
    source[track].retryNotBefore,
    receipt.retryNotBefore,
  );
  const status = receipt.status;
  const blockedReason =
    status === 401 || status === 402 || status === 403
      ? 'access_denied'
      : source.blockedReason;
  return {
    source: {
      ...source,
      [track]: { ...source[track], retryNotBefore },
      blockedReason,
    },
    delta: {
      feedBytes: attempt.phase === 'feed' ? receipt.bytesRead : 0,
      statusBytes: attempt.phase === 'status' ? receipt.bytesRead : 0,
      retryNotBefore,
    },
  };
}

export function createAttemptOperations(
  storage: IngestionStorage,
  docs: Documents,
  contextState: StatusContext,
) {
  async function sourceNeedsRecovery(): Promise<boolean> {
    return storage.inspect(
      operationCost(1),
      async (hold) => {
        hold.charge(operationCost(1));
        const source = readSource(await docs.source('jobicy').get(), 'jobicy');
        return source?.statusApplication.recoveryRequired ?? false;
      },
      true,
    );
  }

  async function reserveAttempt(
    input: ReserveAttemptInput,
    context?: StatusBatchContext,
  ): Promise<AttemptReservation> {
    let lease;
    let members;
    let attempt: AttemptId;
    try {
      const fields = exactFields(input, [
        'lease',
        'runId',
        'source',
        'sequence',
        'requestOrdinal',
        'attemptNumber',
        'maxBodyBytes',
        'phase',
        'statusMemberCount',
      ]);
      lease = validateLease(input.lease);
      const parsed = attemptIdSchema.safeParse({
        runId: input.runId,
        source: input.source,
        phase: input.phase,
        requestOrdinal: input.requestOrdinal,
        attemptNumber: input.attemptNumber,
      });
      if (
        !parsed.success ||
        isStatusUnsupported(parsed.data.source, parsed.data.phase) ||
        !ingestionCountSchema.safeParse(input.sequence).success ||
        !ingestionCountSchema.min(1).safeParse(input.maxBodyBytes).success ||
        (input.phase === 'feed'
          ? fields.statusMemberCount !== null
          : !ingestionCountSchema
              .min(1)
              .max(100)
              .safeParse(input.statusMemberCount).success)
      ) {
        return invalidInput;
      }
      attempt = parsed.data;
      members = validateContext(input, context);
    } catch {
      return invalidInput;
    }
    const { sequence, maxBodyBytes, statusMemberCount } = input;
    const ref = docs.runs.doc(attempt.runId);
    const fingerprint = fingerprintStep(
      lease,
      attempt.runId,
      attempt.source,
      sequence,
      'reserve_attempt',
      [attemptIdentity(attempt), maxBodyBytes, statusMemberCount, members],
    );
    const batchFingerprint =
      members === null
        ? null
        : fingerprintStep(
            lease,
            attempt.runId,
            attempt.source,
            0,
            'reserve_attempt',
            [['status', attempt.requestOrdinal, 1], members],
          );
    const authorized: AttemptReserved = {
      ok: true,
      attemptId: attempt,
      maxBodyBytes,
    };
    const batchId = {
      runId: attempt.runId,
      source: attempt.source,
      requestOrdinal: attempt.requestOrdinal,
    };
    let recovery = contextState.recoveryFor(lease, attempt.runId);
    // Reserve the one bounded recovery scan outside request opportunities.
    let needsRecoveryScan = false;
    const binding = { batch: false, priorDispatch: false };
    if (
      attempt.phase === 'status' &&
      attempt.attemptNumber === 1 &&
      recovery === null
    ) {
      try {
        needsRecoveryScan = await sourceNeedsRecovery();
      } catch (error) {
        return {
          ok: false,
          reason:
            error instanceof IngestionRepositoryError
              ? error.reason
              : 'storage_failure',
        };
      }
    }
    const result = await storage.mutate<AttemptReserved>({
      bucket: 'work',
      useOpportunity: !needsRecoveryScan,
      cost: needsRecoveryScan
        ? {
            ...RESERVE_ATTEMPT_COST,
            reads: RESERVE_ATTEMPT_COST.reads + 2 * statusScanCost('jobicy'),
          }
        : RESERVE_ATTEMPT_COST,
      reference: ref,
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        binding.batch = false;
        binding.priorDispatch = false;
        const { control, run } = await readActiveRun(
          tx,
          docs,
          storage,
          lease,
          attempt.runId,
        );
        requireOpen(control);
        const { summary, progress } = sourceProgress(run);
        const { source, ref: sourceRef } = await requireSource(
          tx,
          docs,
          control,
          attempt.source,
        );
        const now = storage.now();
        verifyLease(control, lease, now);
        const replay = checkWitness(progress, sequence, fingerprint);
        if (replay?.operation === 'reserve_attempt') {
          return replay.result;
        }
        sourceGate(source, run, attempt.phase, now);
        const prior = checkReservation(
          summary,
          progress,
          attempt,
          maxBodyBytes,
        );
        let marker: StatusApplication = source.statusApplication;
        let previousAttemptPossiblyDispatched = null;
        if (attempt.phase === 'status') {
          if (marker.recoveryRequired && attempt.attemptNumber === 1) {
            if (recovery === null && needsRecoveryScan) {
              const retained = await scanStatusCandidates(
                docs,
                'jobicy',
                (query, limit) => tx.query(query, limit),
              );
              if (retained.length !== source.retainedCount) {
                throw new IngestionRepositoryError('unusable_record');
              }
              recovery = {
                lease,
                runId: attempt.runId,
                retained: new Set(
                  retained.map(({ identity }) => identity.recordId),
                ),
                accounted: new Map(),
              };
            }
            if (
              recovery === null ||
              members === null ||
              members.some(
                (id) =>
                  !recovery?.retained.has(id) || recovery.accounted.has(id),
              )
            ) {
              throw new IngestionRepositoryError('blocked');
            }
          }
          const statusContext = contextState.batchFor(lease, batchId);
          if (
            attempt.attemptNumber === 1 &&
            (marker.batch === null ||
              (marker.recoveryRequired &&
                marker.batch.id.runId !== attempt.runId)) &&
            statusMemberCount !== null &&
            batchFingerprint !== null
          ) {
            marker = {
              batch: {
                id: {
                  runId: attempt.runId,
                  source: attempt.source,
                  requestOrdinal: attempt.requestOrdinal,
                },
                memberCount: statusMemberCount,
                appliedCount: 0,
              },
              recoveryRequired: marker.recoveryRequired,
            };
            binding.batch = true;
          } else if (
            attempt.attemptNumber === 2 &&
            prior !== null &&
            marker.batch !== null &&
            marker.batch.id.runId === attempt.runId &&
            marker.batch.id.requestOrdinal === attempt.requestOrdinal &&
            marker.batch.memberCount === statusMemberCount &&
            statusContext?.fingerprint === batchFingerprint
          ) {
            previousAttemptPossiblyDispatched =
              prior.outcome !== 'not_dispatched';
            binding.priorDispatch = previousAttemptPossiblyDispatched;
          } else {
            throw new IngestionRepositoryError('blocked');
          }
        }
        const feed = attempt.phase === 'feed';
        const updated = {
          ...summary,
          feedAttempts: summary.feedAttempts + Number(feed),
          statusAttempts: summary.statusAttempts + Number(!feed),
          retryAttempts:
            summary.retryAttempts + Number(attempt.attemptNumber === 2),
        };
        const track = feed ? 'collection' : 'status';
        writeRun(tx, ref, {
          ...run,
          sources: [updated],
          progress: [
            {
              ...progress,
              outstandingAttempt: {
                attemptId: attempt,
                sequence,
                maxBodyBytes,
                reservedAt: now,
                statusMemberCount,
                previousAttemptPossiblyDispatched,
              },
              lastStep: {
                operation: 'reserve_attempt',
                sequence,
                payloadFingerprint: fingerprint,
                result: authorized,
              },
            },
          ],
        });
        tx.put(sourceRef, {
          ...source,
          [track]: { ...source[track], lastAttemptAt: now },
          statusApplication: marker,
        });
        return authorized;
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
          step.witness.operation === 'reserve_attempt'
        ) {
          return { kind: 'confirmed', result: step.witness.result };
        }
        return step.kind === 'next' ? { kind: 'absent' } : { kind: 'mismatch' };
      },
    });
    if (
      result.kind === 'confirmed' &&
      batchFingerprint !== null &&
      members !== null
    ) {
      if (binding.batch) {
        contextState.rememberBatch({
          fingerprint: batchFingerprint,
          lease,
          id: batchId,
          members,
          previousAttemptPossiblyDispatched: false,
        });
      }
      const current = contextState.batchFor(lease, batchId);
      if (current !== null && binding.priorDispatch) {
        current.previousAttemptPossiblyDispatched = true;
      }
      if (recovery !== null) {
        contextState.rememberRecovery(recovery);
      }
    }
    return result.kind === 'confirmed'
      ? result.result
      : { ok: false, reason: mutationReason(result) };
  }

  async function checkAttemptAdmission(
    input: AttemptAdmissionInput,
  ): Promise<Admission> {
    let lease;
    let attempt;
    try {
      exactFields(input, ['lease', 'attemptId', 'deadlineMs']);
      lease = validateLease(input.lease);
      attempt = attemptIdSchema.parse(input.attemptId);
      if (
        isStatusUnsupported(attempt.source, attempt.phase) ||
        !Number.isFinite(input.deadlineMs)
      ) {
        return invalidInput;
      }
    } catch {
      return invalidInput;
    }
    const deadline = input.deadlineMs;
    try {
      return await storage.inspect(
        ATTEMPT_ADMISSION_COST,
        async (hold) => {
          hold.charge(operationCost(1));
          const control = verifyLease(
            readControl(await docs.control.get()),
            lease,
            storage.now(),
          );
          requireOpen(control);
          if (control.activeRunId !== attempt.runId) {
            throw new IngestionRepositoryError('step_conflict');
          }
          storage.check('work', deadline);
          hold.charge(operationCost(1));
          const run = readRun(
            await docs.runs.doc(attempt.runId).get(),
            lease.datasetId,
          );
          if (run?.result !== 'running' || !sameFence(run.fence, lease)) {
            throw new IngestionRepositoryError('lease_lost');
          }
          storage.check('work', deadline);
          hold.charge(operationCost(1));
          const source = readSource(
            await docs.source(attempt.source).get(),
            attempt.source,
          );
          storage.check('work', deadline);
          hold.charge(operationCost(1));
          const latest = verifyLease(
            readControl(await docs.control.get()),
            lease,
            storage.now(),
          );
          requireOpen(latest);
          if (latest.activeRunId !== attempt.runId) {
            throw new IngestionRepositoryError('step_conflict');
          }
          const now = storage.now();
          verifyLease(latest, lease, now);
          if (source?.retainedCount !== latest.retainedCounts[attempt.source]) {
            throw new IngestionRepositoryError('unusable_record');
          }
          const { outstandingAttempt } = sourceProgress(run).progress;
          if (
            outstandingAttempt === null ||
            !sameAttempt(outstandingAttempt.attemptId, attempt)
          ) {
            throw new IngestionRepositoryError('step_conflict');
          }
          sourceGate(source, run, attempt.phase, now);
          return { ok: true };
        },
        true,
        deadline,
      );
    } catch (error) {
      const reason =
        error instanceof IngestionRepositoryError
          ? error.reason
          : 'storage_failure';
      return { ok: false, reason };
    }
  }

  async function commitAttemptReceipt(
    input: CommitAttemptReceiptInput,
  ): Promise<AttemptReceiptCommit> {
    let lease;
    let attempt: AttemptId;
    let receipt: AttemptReceipt;
    try {
      exactFields(input, ['lease', 'attemptId', 'sequence', 'receipt']);
      lease = validateLease(input.lease);
      attempt = attemptIdSchema.parse(input.attemptId);
      receipt = attemptReceiptSchema.parse(input.receipt);
      if (
        isStatusUnsupported(attempt.source, attempt.phase) ||
        !ingestionCountSchema.safeParse(input.sequence).success
      ) {
        throw new Error('Invalid receipt');
      }
    } catch {
      return { kind: 'refused', reason: 'invalid_input' };
    }
    const { sequence } = input;
    const ref = docs.runs.doc(attempt.runId);
    const fingerprint = receiptFingerprint(lease, attempt, sequence, receipt);
    const result = await storage.mutate<AttemptReceiptCommit>({
      bucket: 'work',
      useOpportunity: true,
      cost: RECEIPT_COST,
      reference: ref,
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        const control = verifyLease(
          readControl(await tx.get(docs.control)),
          lease,
          storage.now(),
        );
        const run = readRun(await tx.get(ref), lease.datasetId);
        if (run === null) {
          throw new IngestionRepositoryError('step_conflict');
        }
        const { summary, progress } = sourceProgress(run);
        const { source, ref: sourceRef } = await requireSource(
          tx,
          docs,
          control,
          attempt.source,
        );
        verifyLease(control, lease, storage.now());
        if (run.result === 'interrupted' && !sameFence(run.fence, lease)) {
          const predecessor = progress.lastStep;
          if (
            predecessor?.operation !== 'commit_attempt_receipt' ||
            !sameAttempt(predecessor.attemptId, attempt) ||
            predecessor.sequence !== sequence ||
            predecessor.payloadFingerprint !==
              receiptFingerprint(run.fence, attempt, sequence, receipt)
          ) {
            throw new IngestionRepositoryError('commit_uncertain');
          }
          if (
            source.retryReceiptUncertain !== null &&
            sameAttempt(source.retryReceiptUncertain, attempt)
          ) {
            const track = attempt.phase === 'feed' ? 'collection' : 'status';
            const health: HealthTrack = {
              ...source[track],
              retryNotBefore: laterWait(
                source[track].retryNotBefore,
                predecessor.result.retryNotBefore,
              ),
            };
            tx.put(sourceRef, {
              ...source,
              [track]: health,
              retryReceiptUncertain: null,
            });
          }
          return { kind: 'replayed', delta: predecessor.result };
        }
        if (
          !sameFence(run.fence, lease) ||
          run.result !== 'running' ||
          control.activeRunId !== attempt.runId
        ) {
          throw new IngestionRepositoryError('step_conflict');
        }
        const replay = checkWitness(progress, sequence, fingerprint);
        if (replay?.operation === 'commit_attempt_receipt') {
          return { kind: 'replayed', delta: replay.result };
        }
        const outstanding = progress.outstandingAttempt;
        if (
          outstanding === null ||
          !sameAttempt(outstanding.attemptId, attempt) ||
          receipt.bytesRead > outstanding.maxBodyBytes
        ) {
          throw new IngestionRepositoryError('step_conflict');
        }
        const committed = receiptHealth(source, attempt, receipt);
        if (
          attempt.phase === 'status' &&
          receipt.outcome === 'not_dispatched' &&
          (outstanding.previousAttemptPossiblyDispatched === false ||
            (attempt.attemptNumber === 1 && !eligibleReceipt(receipt)))
        ) {
          committed.source.statusApplication = {
            ...source.statusApplication,
            batch: null,
          };
        }
        writeRun(tx, ref, {
          ...run,
          sources: [
            {
              ...summary,
              feedBytes: summary.feedBytes + committed.delta.feedBytes,
              statusBytes: summary.statusBytes + committed.delta.statusBytes,
            },
          ],
          progress: [
            {
              ...progress,
              outstandingAttempt: null,
              lastStep: {
                operation: 'commit_attempt_receipt',
                sequence,
                attemptId: attempt,
                receipt,
                result: committed.delta,
                payloadFingerprint: fingerprint,
              },
            },
          ],
        });
        tx.put(sourceRef, committed.source);
        return { kind: 'committed', delta: committed.delta };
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
          step.witness.operation === 'commit_attempt_receipt'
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
  return { reserveAttempt, checkAttemptAdmission, commitAttemptReceipt };
}
import { scanStatusCandidates, statusScanCost } from './status-candidates.ts';
import type { StatusContext } from './status-context.ts';
