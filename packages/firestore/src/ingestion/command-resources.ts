import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CommandResources,
  OperationCost,
  OperationHold,
} from './contracts.ts';

export const FINALIZATION_TIME_MS = 5_000;
export const INGESTION_COMMAND_LIMIT: Readonly<OperationCost> = Object.freeze({
  reads: 25_000,
  writes: 6_000,
  deletes: 3_000,
});
export const INGESTION_FINALIZATION_RESERVE: Readonly<OperationCost> =
  Object.freeze({
    reads: 64,
    writes: 16,
    deletes: 0,
  });
const PASS_WORK_LIMIT: Readonly<OperationCost> = Object.freeze({
  reads: INGESTION_COMMAND_LIMIT.reads - INGESTION_FINALIZATION_RESERVE.reads,
  writes:
    INGESTION_COMMAND_LIMIT.writes - INGESTION_FINALIZATION_RESERVE.writes,
  deletes:
    INGESTION_COMMAND_LIMIT.deletes - INGESTION_FINALIZATION_RESERVE.deletes,
});
const DIMENSIONS = ['reads', 'writes', 'deletes'] as const;
const originalWorkDeadlines = new WeakMap<CommandResources, number>();

export function workDeadline(command: CommandResources): number {
  const original = originalWorkDeadlines.get(command);
  if (original === undefined) {
    return command.deadlineMs - FINALIZATION_TIME_MS;
  }
  return Math.min(original, command.deadlineMs);
}

export function operationCost(
  reads = 0,
  writes = 0,
  deletes = 0,
): OperationCost {
  return { reads, writes, deletes };
}

function validCost(cost: OperationCost): boolean {
  return DIMENSIONS.every(
    (key) => Number.isSafeInteger(cost[key]) && cost[key] >= 0,
  );
}

export function createIngestionCommand(
  deadlineMs: number,
  pass: boolean,
): CommandResources {
  if (!Number.isFinite(deadlineMs)) {
    throw new TypeError('Invalid command deadline');
  }
  const allocated = operationCost();
  const command: CommandResources = {
    deadlineMs,
    tryReserve(bucket, upperBound) {
      const limit =
        pass && bucket === 'work' ? PASS_WORK_LIMIT : INGESTION_COMMAND_LIMIT;
      if (
        !validCost(upperBound) ||
        DIMENSIONS.some((key) => upperBound[key] > limit[key] - allocated[key])
      ) {
        return null;
      }
      const remaining = { ...upperBound };
      for (const key of DIMENSIONS) {
        allocated[key] += remaining[key];
      }

      let open = true;
      return {
        charge(cost) {
          if (
            !open ||
            !validCost(cost) ||
            DIMENSIONS.some((key) => cost[key] > remaining[key])
          ) {
            throw new RangeError('Operation exceeds reserved allowance');
          }
          for (const key of DIMENSIONS) {
            remaining[key] -= cost[key];
          }
        },
        releaseUnused() {
          if (!open) {
            return;
          }
          open = false;
          for (const key of DIMENSIONS) {
            allocated[key] -= remaining[key];
          }
        },
      };
    },
  };
  originalWorkDeadlines.set(
    command,
    pass ? deadlineMs - FINALIZATION_TIME_MS : deadlineMs,
  );
  return command;
}

// Two callbacks per mutation, up to two exact readbacks, and an admission read.
export const RESERVE_ATTEMPT_COST = operationCost(10, 4);
export const ATTEMPT_ADMISSION_COST = operationCost(4);
export const RECEIPT_COST = operationCost(10, 4);
export const observationCost = (size: number) =>
  operationCost(10 + 2 * size, 6 + 2 * size);
export const statusApplicationCost = (size: number) =>
  operationCost(10 + 2 * size, 4 + 2 * size);

export function feedOpportunityCost(pageSize: number): OperationCost {
  const fetched = observationCost(0);
  const observations = observationCost(pageSize);
  const batches = Math.max(1, Math.ceil(pageSize / 20));
  return operationCost(
    RESERVE_ATTEMPT_COST.reads +
      ATTEMPT_ADMISSION_COST.reads +
      RECEIPT_COST.reads +
      fetched.reads +
      observations.reads +
      (batches - 1) * observationCost(0).reads,
    RESERVE_ATTEMPT_COST.writes +
      RECEIPT_COST.writes +
      fetched.writes +
      observations.writes +
      (batches - 1) * observationCost(0).writes,
  );
}

const opportunity = new AsyncLocalStorage<{
  command: CommandResources;
  hold: OperationHold;
}>();

export async function withIngestionOpportunity<T>(
  command: CommandResources,
  pageSize: number,
  run: () => Promise<T>,
): Promise<T | null> {
  return withOpportunity(command, feedOpportunityCost(pageSize), run);
}

export async function withStatusOpportunity<T>(
  command: CommandResources,
  members: number,
  run: () => Promise<T>,
): Promise<T | null> {
  const chunks = Math.ceil(members / 25);
  const cost = operationCost(
    2 *
      (1 +
        RESERVE_ATTEMPT_COST.reads +
        ATTEMPT_ADMISSION_COST.reads +
        RECEIPT_COST.reads) +
      10 * chunks +
      2 * members,
    2 * (RESERVE_ATTEMPT_COST.writes + RECEIPT_COST.writes) +
      4 * chunks +
      2 * members,
  );
  return withOpportunity(command, cost, run);
}

async function withOpportunity<T>(
  command: CommandResources,
  cost: OperationCost,
  run: () => Promise<T>,
): Promise<T | null> {
  const hold = command.tryReserve('work', cost);
  if (hold === null) {
    return null;
  }
  try {
    return await opportunity.run({ command, hold }, run);
  } finally {
    hold.releaseUnused();
  }
}

export function reserveStorage(
  command: CommandResources,
  bucket: 'work' | 'finalization',
  bound: OperationCost,
  useOpportunity: boolean,
): OperationHold | null {
  const active = opportunity.getStore();
  if (useOpportunity && bucket === 'work' && active?.command === command) {
    return {
      charge(cost) {
        active.hold.charge(cost);
      },
      releaseUnused() {
        // The encompassing physical opportunity owns this hold.
      },
    };
  }
  return command.tryReserve(bucket, bound);
}
