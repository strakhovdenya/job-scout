import type { Firestore, Transaction } from '@google-cloud/firestore';
import {
  INGESTION_COMMAND_LIMIT,
  INGESTION_FINALIZATION_RESERVE,
} from '../command-resources.ts';
import type { OperationCost, TransactionIo } from '../repository.ts';

export function fixtureCommand(deadlineMs = 420_000) {
  const charged = { reads: 0, writes: 0, deletes: 0 };
  const reserved = { reads: 0, writes: 0, deletes: 0 };
  const resourceKeys = ['reads', 'writes', 'deletes'] as const;
  const reservations: {
    bucket: 'work' | 'finalization';
    bound: OperationCost;
  }[] = [];
  return {
    deadlineMs,
    charged,
    reserved,
    reservations,
    tryReserve(bucket: 'work' | 'finalization', bound: OperationCost) {
      reservations.push({ bucket, bound: { ...bound } });
      const canReserve = resourceKeys.every((name) => {
        const retained =
          bucket === 'work' ? INGESTION_FINALIZATION_RESERVE[name] : 0;
        return (
          charged[name] + reserved[name] + bound[name] <=
          INGESTION_COMMAND_LIMIT[name] - retained
        );
      });
      if (!canReserve) {
        return null;
      }
      const remaining = { ...bound };
      let released = false;
      for (const name of resourceKeys) {
        reserved[name] += remaining[name];
      }
      return {
        charge(cost: OperationCost) {
          if (
            released ||
            resourceKeys.some(
              (name) =>
                !Number.isSafeInteger(cost[name]) ||
                cost[name] < 0 ||
                cost[name] > remaining[name],
            )
          ) {
            throw new Error('SDK work exceeded its fixture hold');
          }
          for (const name of resourceKeys) {
            remaining[name] -= cost[name];
            reserved[name] -= cost[name];
            charged[name] += cost[name];
          }
        },
        releaseUnused() {
          if (released) {
            return;
          }
          for (const name of resourceKeys) {
            reserved[name] -= remaining[name];
          }
          released = true;
        },
      };
    },
  };
}

type Fault =
  'abort_callback' | 'fail_one_commit' | 'fail_before_commit' | 'lose_ack';

function observeReads(
  transaction: Transaction,
  onRead: () => void,
): Transaction {
  return new Proxy(transaction, {
    get(target, key) {
      const method: unknown = Reflect.get(target, key);
      if (typeof method !== 'function') {
        return method;
      }
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(method, target, args);
        if ((key === 'get' || key === 'getAll') && result instanceof Promise) {
          return result.then((snapshot: unknown) => {
            onRead();
            return snapshot;
          });
        }
        return result;
      };
    },
  });
}

export function transactionFaults(db: Firestore) {
  const faults = new Set<Fault>();
  const invocations: number[] = [];
  const readPaths: string[] = [];
  let entries = 0;
  let readFault = false;
  let beforeRead: () => void | Promise<void> = () => undefined;
  let afterCommit: () => Promise<void> = () => Promise.resolve();
  let afterRead: (() => void) | undefined;
  const seam: TransactionIo = {
    async runTransaction(maxAttempts, operation) {
      invocations.push(maxAttempts);
      const result = await db.runTransaction(
        async (transaction) => {
          entries += 1;
          const subject =
            afterRead === undefined
              ? transaction
              : observeReads(transaction, afterRead);
          const result = await operation(subject);
          if (faults.delete('abort_callback')) {
            // gRPC ABORTED exercises the SDK's own retry loop.
            throw Object.assign(new Error('Synthetic callback aborted'), {
              code: 10,
            });
          }
          if (
            faults.delete('fail_one_commit') ||
            faults.has('fail_before_commit')
          ) {
            throw new Error('Synthetic precommit failure');
          }
          return result;
        },
        { maxAttempts },
      );
      await afterCommit();
      if (faults.delete('lose_ack')) {
        throw new Error('Synthetic lost acknowledgement');
      }
      return result;
    },
    async readStep(ref) {
      readPaths.push(ref.path);
      await beforeRead();
      if (readFault) {
        throw new Error('Synthetic readback unavailable');
      }
      return ref.get();
    },
  };
  return {
    seam,
    afterSdkRead(action: () => void) {
      afterRead = action;
    },
    holdAfterCommit(block: () => Promise<void>) {
      afterCommit = block;
    },
    enable(...failures: Fault[]) {
      for (const failure of failures) {
        faults.add(failure);
      }
    },
    makeReadbackUnavailable() {
      readFault = true;
    },
    atReadback(action: () => void | Promise<void>) {
      beforeRead = action;
    },
    get entries() {
      return entries;
    },
    invocations,
    readPaths,
  };
}
