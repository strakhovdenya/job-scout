import type { Firestore } from '@google-cloud/firestore';
import { createAttemptOperations } from './attempt-repository.ts';
import type {
  IngestionClocks,
  IngestionRepository,
  TransactionIo,
} from './contracts.ts';
import { ingestionDocuments } from './documents.ts';
import { createLeaseOperations } from './fence.ts';
import { createObservationOperations } from './observation-repository.ts';
import { createReadOperations, createRunOperations } from './run-repository.ts';
import { createIngestionStorage } from './transaction.ts';

export * from './contracts.ts';

export function createIngestionRepository(
  db: Firestore,
  clocks: IngestionClocks,
  transactionIo?: TransactionIo,
): IngestionRepository {
  const storage = createIngestionStorage(db, clocks, transactionIo);
  const documents = ingestionDocuments(db);
  return {
    ...createLeaseOperations(storage, documents),
    ...createRunOperations(storage, documents),
    ...createAttemptOperations(storage, documents),
    ...createObservationOperations(storage, documents),
    ...createReadOperations(storage, documents),
  };
}
