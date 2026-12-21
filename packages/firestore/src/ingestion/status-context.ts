import type { StatusBatchId, StatusMemberCheck } from '@job-scout/core';
import type { Lease } from './contracts.ts';
import { sameFence } from './documents.ts';

interface OrderedBatch {
  fingerprint: string;
  lease: Lease;
  id: StatusBatchId;
  members: readonly string[];
  previousAttemptPossiblyDispatched: boolean;
}

interface Recovery {
  lease: Lease;
  runId: string;
  retained: ReadonlySet<string>;
  accounted: Map<string, string | null>;
}

export function sameBatch(left: StatusBatchId, right: StatusBatchId): boolean {
  return (
    left.runId === right.runId &&
    left.source === right.source &&
    left.requestOrdinal === right.requestOrdinal
  );
}

export function createStatusContext() {
  let batch: OrderedBatch | null = null;
  let recovery: Recovery | null = null;
  return {
    rememberBatch(value: OrderedBatch) {
      batch = value;
    },
    batchFor(lease: Lease, id: StatusBatchId) {
      if (
        batch !== null &&
        sameFence(batch.lease, lease) &&
        sameBatch(batch.id, id)
      ) {
        return batch;
      }
      return null;
    },
    rememberRecovery(value: Recovery) {
      recovery = value;
    },
    recoveryFor(lease: Lease, runId: string) {
      if (
        recovery !== null &&
        sameFence(recovery.lease, lease) &&
        recovery.runId === runId
      ) {
        return recovery;
      }
      return null;
    },
  };
}

export type StatusContext = ReturnType<typeof createStatusContext>;

export function matchesSlice(
  members: readonly string[],
  offset: number,
  checks: readonly StatusMemberCheck[],
): boolean {
  return (
    offset + checks.length <= members.length &&
    checks.every((check, index) => check.recordId === members[offset + index])
  );
}
