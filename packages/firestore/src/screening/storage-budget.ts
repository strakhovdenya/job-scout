export interface StorageBudget {
  reads: number;
  writes: number;
  finalReads: number;
  finalWrites: number;
}

export const initialStorageBudget: Readonly<StorageBudget> = Object.freeze({
  reads: 120_000 - 128,
  writes: 30_000 - 16,
  finalReads: 128,
  finalWrites: 16,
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
