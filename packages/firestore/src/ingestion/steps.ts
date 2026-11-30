import {
  hashIngestionJson,
  type AttemptId,
  type AttemptReceipt,
  type SourceKey,
} from '@job-scout/core';
import {
  IngestionRepositoryError,
  type Fence,
  type StepCommit,
} from './contracts.ts';
import {
  sameFence,
  type Progress,
  type StoredRun,
  type Witness,
} from './documents.ts';
import { sourceProgress } from './run-state.ts';
import type { MutationResult } from './transaction.ts';

export function fingerprintStep(
  fence: Fence,
  runId: string,
  source: SourceKey,
  sequence: number,
  operation: Witness['operation'],
  payload: unknown,
): string {
  return hashIngestionJson([
    'ingestion-step-v1',
    fence.datasetId,
    fence.generation,
    fence.token,
    runId,
    source,
    sequence,
    operation,
    payload,
  ]);
}

export function attemptIdentity(attempt: AttemptId) {
  return [attempt.phase, attempt.requestOrdinal, attempt.attemptNumber];
}

export function receiptFingerprint(
  fence: Fence,
  attempt: AttemptId,
  sequence: number,
  receipt: AttemptReceipt,
): string {
  return fingerprintStep(
    fence,
    attempt.runId,
    attempt.source,
    sequence,
    'commit_attempt_receipt',
    [
      attemptIdentity(attempt),
      [
        receipt.outcome,
        receipt.failure,
        receipt.status,
        receipt.bytesRead,
        receipt.retryNotBefore,
      ],
    ],
  );
}

export function classifyWitness(
  progress: Progress,
  sequence: number,
  payloadFingerprint: string,
) {
  const witness = progress.lastStep;
  if (
    witness?.sequence === sequence &&
    witness.payloadFingerprint === payloadFingerprint
  ) {
    return { kind: 'replay' as const, witness };
  }
  if ((witness?.sequence ?? -1) + 1 === sequence) {
    return { kind: 'next' as const };
  }
  return { kind: 'conflict' as const };
}

export function checkWitness(
  progress: Progress,
  sequence: number,
  payloadFingerprint: string,
): Witness | null {
  const step = classifyWitness(progress, sequence, payloadFingerprint);
  if (step.kind === 'conflict') {
    throw new IngestionRepositoryError('step_conflict');
  }
  return step.kind === 'replay' ? step.witness : null;
}

export function proveWitness(
  run: StoredRun | null,
  lease: Fence,
  sequence: number,
  payloadFingerprint: string,
) {
  if (run?.result !== 'running' || !sameFence(run.fence, lease)) {
    return { kind: 'conflict' as const };
  }
  return classifyWitness(
    sourceProgress(run).progress,
    sequence,
    payloadFingerprint,
  );
}

export function stepResult<D>(
  outcome: MutationResult<StepCommit<D>>,
): StepCommit<D> {
  if (outcome.kind === 'confirmed') {
    return outcome.result;
  }
  if (outcome.kind === 'uncertain') {
    return { kind: 'uncertain', reason: 'commit_uncertain' };
  }
  return outcome;
}
