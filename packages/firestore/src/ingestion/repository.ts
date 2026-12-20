import type { Firestore } from '@google-cloud/firestore';
import type {
  Instant,
  RecordId,
  SourceIdentity,
  SourceKey,
  StatusBatchId,
  StatusMemberCheck,
  UUID,
} from '@job-scout/core';
import { createAttemptOperations } from './attempt-repository.ts';
import type {
  IngestionClocks,
  IngestionRepository,
  Lease,
  StepCommit,
  TransactionIo,
} from './contracts.ts';
import { ingestionDocuments } from './documents.ts';
import { createLeaseOperations } from './fence.ts';
import { createObservationOperations } from './observation-repository.ts';
import { createReadOperations, createRunOperations } from './run-repository.ts';
import { createIngestionStorage } from './transaction.ts';

export * from './contracts.ts';

interface StatusOperations {
  listStatusCandidates(source: SourceKey): Promise<
    readonly {
      identity: SourceIdentity;
      lastStatusAttemptAt: Instant | null;
      firstSeenAt: Instant;
    }[]
  >;
  commitStatus(input: {
    lease: Lease;
    batchId: StatusBatchId;
    sequence: number;
    checks: readonly StatusMemberCheck[];
  }): Promise<StepCommit<{ appliedCount: number; pendingCount: number }>>;
  finishStatusRecovery(input: {
    lease: Lease;
    source: SourceKey;
    runId: UUID;
    coveredIds: readonly RecordId[];
  }): Promise<{ kind: 'confirmed' | 'pending' | 'uncertain' }>;
}

export function createIngestionRepository(
  db: Firestore,
  clocks: IngestionClocks,
  transactionIo?: TransactionIo,
): IngestionRepository & StatusOperations {
  const storage = createIngestionStorage(db, clocks, transactionIo);
  const documents = ingestionDocuments(db);
  return {
    ...createLeaseOperations(storage, documents),
    ...createRunOperations(storage, documents),
    ...createAttemptOperations(storage, documents),
    ...createObservationOperations(storage, documents),
    ...createReadOperations(storage, documents),
    listStatusCandidates() {
      throw new Error('Issue #10: listStatusCandidates is not implemented');
    },
    commitStatus() {
      throw new Error('Issue #10: commitStatus is not implemented');
    },
    finishStatusRecovery() {
      throw new Error('Issue #10: finishStatusRecovery is not implemented');
    },
  };
}
