import { screeningLimits } from '@job-scout/core';

export interface StorageBudget {
  reads: number;
  writes: number;
  finalReads: number;
  finalWrites: number;
}

export const initialStorageBudget: Readonly<StorageBudget> = Object.freeze({
  reads:
    screeningLimits.storageBudget.reads -
    screeningLimits.finalStorageReserve.reads,
  writes:
    screeningLimits.storageBudget.writes -
    screeningLimits.finalStorageReserve.writes,
  finalReads: screeningLimits.finalStorageReserve.reads,
  finalWrites: screeningLimits.finalStorageReserve.writes,
});

export function holdStorage(
  budget: StorageBudget,
  reads: number,
  writes: number,
  finalization: boolean,
): StorageBudget | null {
  const next = { ...budget };
  if (finalization) {
    next.finalReads -= reads;
    next.finalWrites -= writes;
  } else {
    next.reads -= reads;
    next.writes -= writes;
  }
  if (Object.values(next).some((amount) => amount < 0)) {
    return null;
  }
  return next;
}
