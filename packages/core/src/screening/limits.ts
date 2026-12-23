const mebibyte = 1024 ** 2;

export const screeningLimits = Object.freeze({
  commandMs: 2_400_000,
  ownershipMs: 2_460_000,
  finalizationMs: 30_000,
  commandCloseReserveMs: 5_000,
  storageBudget: Object.freeze({
    reads: 120_000,
    writes: 30_000,
    deletes: 3_000,
  }),
  finalStorageReserve: Object.freeze({
    reads: 128,
    writes: 16,
  }),
  reportMaxCount: 8,
  maxRecords: 300,
  maxReportBytes: 4 * mebibyte,
  maxRequests: 300,
  maxCommandCount: 301,
  maxConcurrency: 4,
});
