import {
  canonicalIngestionJson,
  hashIngestionJson,
  screeningQuotaIdSchema,
} from '@job-scout/core';
import type {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Transaction,
} from '@google-cloud/firestore';
import { exactFields, parseStored } from '../ingestion/documents.ts';
import { IngestionRepositoryError } from '../ingestion/contracts.ts';
import { decoder, type Decoder } from './documents.ts';
import type {
  ScreeningMutation,
  ScreeningRepositoryControls,
} from './contracts.ts';

class ScreeningRefusal extends Error {}

export function refuse(reason: string): never {
  throw new ScreeningRefusal(reason);
}

export function documentValue<T>(
  snapshot: DocumentSnapshot,
  schema: Decoder<T>,
): T | null {
  if (!snapshot.exists) {
    return null;
  }
  const parsed = schema.safeParse(snapshot.data());
  if (!parsed.success) {
    refuse('invalid_storage');
  }
  return parsed.data;
}

export function screeningTransactions(
  db: Firestore,
  namespace: string,
  controls: ScreeningRepositoryControls,
) {
  const io = controls.io ?? {
    runTransaction: <T>(
      maxAttempts: number,
      run: (transaction: Transaction) => Promise<T>,
    ) => db.runTransaction(run, { maxAttempts }),
    readStep: (ref: DocumentReference) => ref.get(),
  };
  let disposed = false;
  let reads = 0;
  let writes = 0;
  let finalReads = 0;
  let finalWrites = 0;

  async function bounded<T>(
    deadlineMs: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const remaining = Math.min(5_000, deadlineMs - controls.now());
    if (disposed || remaining <= 0 || !Number.isFinite(remaining)) {
      refuse('time_limit');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new ScreeningRefusal('time_limit'));
      }, remaining);
    });
    try {
      return await Promise.race([operation(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  function charge(isRead: boolean, finalization: boolean) {
    if (finalization) {
      if (isRead && ++finalReads <= 128) {
        return;
      }
      if (!isRead && ++finalWrites <= 16) {
        return;
      }
    } else {
      if (isRead && ++reads <= 25_000 - 128) {
        return;
      }
      if (!isRead && ++writes <= 6_000 - 16) {
        return;
      }
    }
    refuse('storage_limit');
  }

  async function read(
    ref: DocumentReference,
    deadline = Infinity,
  ): Promise<DocumentSnapshot> {
    charge(true, false);
    return bounded(deadline, () => io.readStep(ref));
  }

  async function mutate<T>(
    kind: string,
    operationId: string,
    input: unknown,
    schema: Decoder<T>,
    apply: (transaction: ScreeningTransaction) => Promise<T>,
    options: {
      deadline?: number;
      finalization?: boolean;
      replay?: (transaction: ScreeningTransaction, value: T) => Promise<void>;
    } = {},
  ): Promise<ScreeningMutation<T>> {
    if (!screeningQuotaIdSchema.safeParse(operationId).success) {
      return { kind: 'refused', reason: 'invalid_operation' };
    }
    const { deadline = Infinity, finalization = false } = options;
    const key = hashIngestionJson([namespace, operationId]);
    const digest = hashIngestionJson([kind, input]);
    const ref = db.collection('screeningOperations').doc(key);
    const witness = decoder((stored) => {
      const fields = exactFields(stored, ['digest', 'value']);
      if (fields.digest !== digest) {
        throw new IngestionRepositoryError('unusable_record');
      }
      return { value: parseStored(schema, fields.value) };
    });
    let open = true;
    let callbacks = 0;
    let attempted: T | undefined;
    function check() {
      if (
        !open ||
        disposed ||
        controls.now() >= deadline ||
        (!finalization && controls.signal.aborted)
      ) {
        refuse('time_limit');
      }
    }
    try {
      check();
      const value = await bounded(deadline, () =>
        io.runTransaction(2, async (transaction) => {
          if (++callbacks > 2) {
            refuse('transaction_limit');
          }
          const guarded = {
            async get(document: DocumentReference) {
              check();
              charge(true, finalization);
              const snapshot = await transaction.get(document);
              check();
              return snapshot;
            },
            put(document: DocumentReference, data: DocumentData) {
              check();
              charge(false, finalization);
              transaction.set(document, data);
            },
            merge(document: DocumentReference, data: DocumentData) {
              check();
              charge(false, finalization);
              transaction.set(document, data, { merge: true });
            },
          };
          const prior = documentValue(await guarded.get(ref), witness);
          if (prior) {
            await options.replay?.(guarded, prior.value);
            return prior.value;
          }
          const result = await apply(guarded);
          guarded.put(ref, { digest, value: result });
          attempted = result;
          return result;
        }),
      );
      check();
      return { kind: 'confirmed', value };
    } catch (error) {
      open = false;
      if (error instanceof ScreeningRefusal && attempted === undefined) {
        return { kind: 'refused', reason: error.message };
      }
      try {
        if (attempted !== undefined && controls.now() < deadline) {
          charge(true, finalization);
          const proven = documentValue(
            await bounded(deadline, () => io.readStep(ref)),
            witness,
          );
          if (
            proven &&
            canonicalIngestionJson(proven.value) ===
              canonicalIngestionJson(attempted)
          ) {
            return { kind: 'confirmed', value: proven.value };
          }
        }
      } catch {
        // An unavailable or incompatible witness cannot confirm a commit.
      }
      return { kind: 'uncertain' };
    } finally {
      open = false;
    }
  }

  return {
    mutate,
    read,
    async verify(operation: () => Promise<boolean>) {
      try {
        return !controls.signal.aborted && (await bounded(Infinity, operation));
      } catch {
        return false;
      }
    },
    async dispose() {
      if (!disposed) {
        disposed = true;
        await db.terminate();
      }
    },
  };
}

export interface ScreeningTransaction {
  get(document: DocumentReference): Promise<DocumentSnapshot>;
  put(document: DocumentReference, data: DocumentData): void;
  merge(document: DocumentReference, data: DocumentData): void;
}
