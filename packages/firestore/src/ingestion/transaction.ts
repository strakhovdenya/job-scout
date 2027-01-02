import type {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Query,
  QuerySnapshot,
  Transaction,
} from '@google-cloud/firestore';
import { ingestionInstantSchema, type StopCode } from '@job-scout/core';
import {
  operationCost,
  reserveStorage,
  workDeadline,
} from './command-resources.ts';
import {
  IngestionRepositoryError,
  type IngestionClocks,
  type OperationCost,
  type OperationHold,
  type TransactionIo,
} from './contracts.ts';

type Bucket = 'work' | 'finalization';
export type Proof<T> =
  { kind: 'confirmed'; result: T } | { kind: 'absent' } | { kind: 'mismatch' };
export type MutationResult<T> =
  | { kind: 'confirmed'; result: T }
  | { kind: 'refused'; reason: StopCode }
  | { kind: 'uncertain' };

export class IngestionTransaction {
  constructor(
    transaction: Transaction,
    hold: OperationHold,
    meter: QueryMeter,
    revisionCheck: () => void,
  ) {
    this.transaction = transaction;
    this.hold = hold;
    this.meter = meter;
    this.check = revisionCheck;
  }

  private readonly transaction: Transaction;
  private readonly hold: OperationHold;
  private readonly meter: QueryMeter;
  readonly check: () => void;

  async get(ref: DocumentReference): Promise<DocumentSnapshot> {
    this.check();
    this.hold.charge(operationCost(1));
    return this.transaction.get(ref);
  }

  async query(query: Query, limit: number): Promise<QuerySnapshot> {
    this.check();
    return this.meter.query(limit, () =>
      this.transaction.get(query.limit(limit)),
    );
  }

  async count(query: Query, maxCount: number): Promise<number> {
    this.check();
    return this.meter.count(maxCount, async () => {
      const snapshot = await this.transaction.get(query.count());
      return snapshot.data().count;
    });
  }

  put(ref: DocumentReference, data: DocumentData): void {
    this.check();
    this.hold.charge(operationCost(0, 1));
    this.transaction.set(ref, data);
  }

  delete(ref: DocumentReference): void {
    this.check();
    this.hold.charge(operationCost(0, 0, 1));
    this.transaction.delete(ref);
  }
}

export function aggregateCountReadCost(entries: number): number {
  return Math.max(1, Math.ceil(entries / 1_000));
}

export function createQueryMeter(hold: OperationHold) {
  const pending = new Set<() => void>();
  return {
    async query(
      limit: number,
      get: () => Promise<QuerySnapshot>,
    ): Promise<QuerySnapshot> {
      let count = limit;
      function charge() {
        if (pending.delete(charge)) {
          hold.charge(operationCost(count));
        }
      }
      pending.add(charge);
      try {
        const result = await get();
        count = Math.max(1, result.size);
        return result;
      } finally {
        charge();
      }
    },
    async count(maxCount: number, get: () => Promise<number>): Promise<number> {
      let billedReads = aggregateCountReadCost(maxCount);
      function charge() {
        if (pending.delete(charge)) {
          hold.charge(operationCost(billedReads));
        }
      }
      pending.add(charge);
      try {
        const actualCount = await get();
        billedReads = aggregateCountReadCost(actualCount);
        return actualCount;
      } finally {
        charge();
      }
    },
    close() {
      // If the result is still unavailable, account for the full dispatched query.
      for (const charge of pending) {
        charge();
      }
    },
  };
}

type QueryMeter = ReturnType<typeof createQueryMeter>;

interface Mutation<T> {
  bucket: Bucket;
  cost: OperationCost;
  useOpportunity?: boolean;
  reference: DocumentReference;
  execute: (transaction: IngestionTransaction) => Promise<T>;
  prove: (snapshot: DocumentSnapshot, attempted: T | undefined) => Proof<T>;
  confirm?: (
    get: (ref: DocumentReference) => Promise<DocumentSnapshot>,
  ) => Promise<boolean>;
}

export function createIngestionStorage(
  db: Firestore,
  clocks: IngestionClocks,
  seam?: TransactionIo,
) {
  const io: TransactionIo = seam ?? {
    runTransaction: (maxAttempts, callback) =>
      db.runTransaction(callback, { maxAttempts }),
    readStep: (ref) => ref.get(),
  };

  function now(): string {
    const value = ingestionInstantSchema.safeParse(clocks.now());
    if (!value.success) {
      throw new IngestionRepositoryError('storage_failure');
    }
    return value.data;
  }

  function remainingMs(bucket: Bucket, limit: number): number {
    const deadline = clocks.command.deadlineMs;
    const elapsed = clocks.elapsedMs();
    const applicable =
      bucket === 'work' ? workDeadline(clocks.command) : deadline;
    if (!Number.isFinite(deadline) || !Number.isFinite(elapsed)) {
      return 0;
    }
    return Math.min(applicable, limit) - elapsed;
  }

  function check(bucket: Bucket, limit = Infinity): void {
    if (remainingMs(bucket, limit) <= 0) {
      throw new IngestionRepositoryError('time_cap');
    }
  }

  async function withinDeadline<T>(
    bucket: Bucket,
    limit: number,
    operation: () => Promise<T>,
    expire: () => void,
  ): Promise<T> {
    check(bucket, limit);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      function observeDeadline() {
        const remaining = remainingMs(bucket, limit);
        if (remaining <= 0) {
          expire();
          reject(new IngestionRepositoryError('time_cap'));
          return;
        }
        timer = setTimeout(observeDeadline, Math.min(remaining, 250));
      }
      observeDeadline();
    });
    try {
      return await Promise.race([deadline, operation()]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function mutate<T>(operation: Mutation<T>): Promise<MutationResult<T>> {
    const { bucket } = operation;
    const hold = reserveStorage(
      clocks.command,
      bucket,
      operation.cost,
      operation.useOpportunity ?? false,
    );
    if (hold === null) {
      return { kind: 'refused', reason: 'firestore_cap' };
    }
    let remaining = 2;
    let attempted: T | undefined;
    let open = true;
    const meter = createQueryMeter(hold);
    const expire = () => {
      open = false;
    };
    const assertOpen = () => {
      if (!open) {
        throw new IngestionRepositoryError('time_cap');
      }
      check(bucket);
    };
    try {
      while (remaining > 0) {
        try {
          assertOpen();
          const result = await withinDeadline(
            bucket,
            Infinity,
            () =>
              io.runTransaction(remaining, async (transaction) => {
                if (remaining <= 0) {
                  throw new IngestionRepositoryError('storage_failure');
                }
                remaining -= 1;
                assertOpen();
                const session = new IngestionTransaction(
                  transaction,
                  hold,
                  meter,
                  assertOpen,
                );
                attempted = await operation.execute(session);
                return attempted;
              }),
            expire,
          );
          assertOpen();
          return { kind: 'confirmed', result };
        } catch (error) {
          if (
            error instanceof IngestionRepositoryError &&
            attempted === undefined
          ) {
            return { kind: 'refused', reason: error.reason };
          }
          try {
            assertOpen();
            const get = async (ref: DocumentReference) => {
              assertOpen();
              hold.charge(operationCost(1));
              const snapshot = await withinDeadline(
                bucket,
                Infinity,
                () => io.readStep(ref),
                expire,
              );
              assertOpen();
              return snapshot;
            };
            const proof = operation.prove(
              await get(operation.reference),
              attempted,
            );
            if (proof.kind === 'mismatch') {
              return { kind: 'uncertain' };
            }
            if (
              operation.confirm !== undefined &&
              !(await operation.confirm(get))
            ) {
              return { kind: 'uncertain' };
            }
            if (proof.kind === 'confirmed') {
              assertOpen();
              return { kind: 'confirmed', result: proof.result };
            }
            if (remaining === 2) {
              // No callback ran, so permit just one bounded SDK retry.
              remaining = 1;
            }
          } catch {
            return { kind: 'uncertain' };
          }
        }
      }
      return { kind: 'uncertain' };
    } finally {
      open = false;
      meter.close();
      hold.releaseUnused();
    }
  }

  async function inspect<T>(
    cost: OperationCost,
    read: (hold: OperationHold, query: QueryMeter['query']) => Promise<T>,
    useOpportunity = false,
    deadline = Infinity,
  ): Promise<T> {
    check('work', deadline);
    const hold = reserveStorage(clocks.command, 'work', cost, useOpportunity);
    if (hold === null) {
      throw new IngestionRepositoryError('firestore_cap');
    }
    const meter = createQueryMeter(hold);
    let open = true;
    const activeHold: OperationHold = {
      charge(cost) {
        if (!open) {
          throw new IngestionRepositoryError('time_cap');
        }
        check('work', deadline);
        hold.charge(cost);
      },
      releaseUnused() {
        // Inspection retains ownership until its query settles or times out.
      },
    };
    const expire = () => {
      open = false;
    };
    try {
      const value = await withinDeadline(
        'work',
        deadline,
        () => read(activeHold, (limit, get) => meter.query(limit, get)),
        expire,
      );
      check('work', deadline);
      return value;
    } catch (error) {
      if (error instanceof IngestionRepositoryError) {
        throw error;
      }
      throw new IngestionRepositoryError('storage_failure');
    } finally {
      open = false;
      meter.close();
      hold.releaseUnused();
    }
  }

  return { db, clocks, check, now, mutate, inspect };
}

export type IngestionStorage = ReturnType<typeof createIngestionStorage>;
