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
  ScreeningLease,
  ScreeningMutation,
  ScreeningRepositoryControls,
} from './contracts.ts';
import {
  holdStorage,
  initialStorageBudget,
  type StorageBudget,
} from './storage-budget.ts';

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
  let acquisitionProof: string | undefined;
  const isDisposed = () => disposed;
  let preAdmission = { ...initialStorageBudget };
  let active:
    | {
        lease: ScreeningLease;
        workDeadline: number;
        finalDeadline: number;
        balance: StorageBudget;
        groupClaimPossible?: boolean;
        closing?: { unused: StorageBudget; finalization: boolean };
      }
    | undefined;

  function hasLease(lease: ScreeningLease) {
    return (
      active?.lease.token === lease.token &&
      active.lease.generation === lease.generation
    );
  }

  async function bounded<T>(
    deadlineMs: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const remaining = Math.min(15_000, deadlineMs - controls.now());
    if (isDisposed() || remaining <= 0 || !Number.isFinite(remaining)) {
      refuse('time_limit');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new ScreeningRefusal('time_limit'));
      }, remaining);
    });
    try {
      const result = await Promise.race([operation(), timeout]);
      if (isDisposed() || controls.now() >= deadlineMs) {
        refuse('time_limit');
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  function charge(isRead: boolean, finalization: boolean) {
    const balance = active?.balance ?? preAdmission;
    const updated = holdStorage(
      balance,
      Number(isRead),
      Number(!isRead),
      finalization,
    );
    if (!updated) {
      refuse('storage_limit');
    }
    if (active) {
      active.balance = updated;
    } else {
      preAdmission = updated;
    }
  }

  async function read(
    ref: DocumentReference,
    deadline = Infinity,
  ): Promise<DocumentSnapshot> {
    if (active?.closing || controls.signal.aborted) {
      refuse('time_limit');
    }
    charge(true, false);
    return bounded(Math.min(deadline, active?.workDeadline ?? Infinity), () =>
      io.readStep(ref),
    );
  }

  async function readSnapshot<T>(
    apply: (reader: Pick<ScreeningTransaction, 'get'>) => Promise<T>,
  ): Promise<T> {
    const deadline = Math.min(
      controls.now() + 5_000,
      active?.workDeadline ?? Infinity,
    );
    const check = () => {
      if (
        active?.closing ||
        controls.signal.aborted ||
        controls.now() >= deadline ||
        isDisposed()
      ) {
        refuse('time_limit');
      }
    };
    check();
    return bounded(deadline, () =>
      io.runTransaction(1, async (tx) =>
        apply({
          async get(ref) {
            check();
            charge(true, false);
            return tx.get(ref);
          },
        }),
      ),
    );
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
      maxAttempts?: number;
      replay?: (transaction: ScreeningTransaction, value: T) => Promise<void>;
      witnessBytes?: number;
      shouldRecord?: (value: T) => boolean;
      recordOnlyChanges?: boolean;
    } = {},
  ): Promise<ScreeningMutation<T>> {
    if (!screeningQuotaIdSchema.safeParse(operationId).success) {
      return { kind: 'refused', reason: 'invalid_operation' };
    }
    const { finalization = false } = options;
    const maxAttempts = finalization ? 1 : (options.maxAttempts ?? 2);
    const limit =
      finalization || kind === 'close'
        ? active?.finalDeadline
        : active?.workDeadline;
    const deadline = Math.min(options.deadline ?? Infinity, limit ?? Infinity);
    const key = hashIngestionJson([namespace, operationId]);
    const digest = hashIngestionJson([kind, input]);
    const ref = db.collection('screeningOperations').doc(key);
    const witness = decoder((stored) => {
      const fields = exactFields(stored, ['digest', 'value']);
      if (fields.digest !== digest) {
        if (options.witnessBytes !== undefined) {
          refuse('operation_mismatch');
        }
        throw new IngestionRepositoryError('unusable_record');
      }
      if (
        options.witnessBytes !== undefined &&
        Buffer.byteLength(canonicalIngestionJson(stored)) > options.witnessBytes
      ) {
        refuse('invalid_storage');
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
        (active?.closing && kind !== 'close') ||
        controls.now() >= deadline ||
        (!finalization && controls.signal.aborted)
      ) {
        refuse('time_limit');
      }
    }
    try {
      check();
      const value = await bounded(deadline, () =>
        io.runTransaction(maxAttempts, async (transaction) => {
          if (++callbacks > maxAttempts) {
            refuse('transaction_limit');
          }
          const effects = { changed: false };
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
              effects.changed = true;
            },
            merge(document: DocumentReference, data: DocumentData) {
              check();
              charge(false, finalization);
              transaction.set(document, data, { merge: true });
              effects.changed = true;
            },
          };
          const prior = documentValue(await guarded.get(ref), witness);
          if (prior) {
            await options.replay?.(guarded, prior.value);
            return prior.value;
          }
          const result = await apply(guarded);
          if (
            (effects.changed ||
              (!options.recordOnlyChanges &&
                options.witnessBytes !== undefined)) &&
            (options.shouldRecord?.(result) ?? true)
          ) {
            const proof = { digest, value: result };
            if (
              options.witnessBytes !== undefined &&
              Buffer.byteLength(canonicalIngestionJson(proof)) >
                options.witnessBytes
            ) {
              refuse('storage_limit');
            }
            guarded.put(ref, proof);
            attempted = result;
          }
          return result;
        }),
      );
      check();
      if (kind === 'acquire') {
        acquisitionProof = key;
      }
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
            if (kind === 'acquire') {
              acquisitionProof = key;
            }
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
    bounded,
    read,
    readSnapshot,
    acquisitionProof: () => acquisitionProof,
    hasLease,
    canFinalizeGroup(lease: ScreeningLease) {
      return (
        active &&
        hasLease(lease) &&
        holdStorage(active.balance, 15, 13, true) !== null
      );
    },
    useProtectedGroupSettlement(lease: ScreeningLease) {
      return (
        active &&
        hasLease(lease) &&
        holdStorage(active.balance, 28, 26, false) === null
      );
    },
    noteGroupClaim(lease: ScreeningLease, possible: boolean) {
      if (active && hasLease(lease)) {
        active.groupClaimPossible = possible;
      }
    },
    activate(
      lease: ScreeningLease,
      balance: StorageBudget,
      workDeadline: number,
      finalDeadline: number,
    ) {
      if (!hasLease(lease)) {
        active = { lease, balance, workDeadline, finalDeadline };
      }
    },
    closeBudget(lease: ScreeningLease) {
      if (
        !active ||
        !hasLease(lease) ||
        controls.now() >= active.finalDeadline
      ) {
        return null;
      }
      if (active.closing) {
        return null;
      }
      let finalization =
        controls.signal.aborted || controls.now() >= active.workDeadline;
      // Include the longest abandonment path and an exact witness read.
      const reservedClose = active.groupClaimPossible;
      let projected = { reads: 16, writes: 12, finalReads: 8, finalWrites: 6 };
      if (reservedClose === true) {
        projected = { reads: 15, writes: 14, finalReads: 8, finalWrites: 7 };
      } else if (reservedClose === false) {
        projected = { reads: 7, writes: 6, finalReads: 4, finalWrites: 3 };
      }
      let unused = finalization
        ? holdStorage(
            active.balance,
            projected.finalReads,
            projected.finalWrites,
            true,
          )
        : holdStorage(active.balance, projected.reads, projected.writes, false);
      if (!unused && !finalization) {
        finalization = true;
        unused = holdStorage(
          active.balance,
          projected.finalReads,
          projected.finalWrites,
          true,
        );
      }
      if (!unused) {
        return null;
      }
      active.closing = { unused, finalization };
      return active.closing;
    },
    finishClose() {
      active = undefined;
    },
    async verify(operation: () => Promise<boolean>) {
      try {
        return (
          !controls.signal.aborted &&
          (await bounded(active?.workDeadline ?? Infinity, operation))
        );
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
