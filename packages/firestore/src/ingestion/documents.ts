import type { DocumentSnapshot, Firestore } from '@google-cloud/firestore';
import {
  attemptIdSchema,
  attemptReceiptSchema,
  committedDeltaSchema,
  fetchedDeltaSchema,
  hashIngestionJson,
  ingestionCountSchema,
  ingestionHashSchema,
  ingestionInstantSchema,
  ingestionRunSchema,
  ingestionUuidSchema,
  sourceHealthSchema,
  sourceKeySchema,
  stopCodeSchema,
  type AttemptId,
  type AttemptReceipt,
  type IngestionRun,
  type SourceHealth,
  type SourceKey,
  type StopCode,
} from '@job-scout/core';
import {
  IngestionRepositoryError,
  type AttemptReserved,
  type Fence,
  type Lease,
  type ObservationDelta,
  type ReceiptDelta,
} from './contracts.ts';

export const SOURCES = [
  'jobicy',
  'himalayas',
  'greenhouse',
  'ashby',
  'lever',
] as const;
export const MAX_HISTORY = 64;
export const MAX_RECORDS = {
  jobicy: 2_800,
  himalayas: 2_800,
  greenhouse: 2_800,
  ashby: 2_800,
  lever: 2_800,
};

type Cleanup = { kind: 'clear' } | { kind: 'pending'; reason: StopCode };
export interface Control {
  datasetId: string;
  generation: number;
  cleanup: Cleanup;
  lease: Pick<Lease, 'token' | 'expiresAt'> | null;
  activeRunId: string | null;
  firstAdmittedRunId: string | null;
  retainedCounts: Record<SourceKey, number>;
  deletionGaps: Record<SourceKey, boolean>;
  pilotFingerprint: null;
  admittedSlotMask: 0;
}

interface WitnessBase {
  sequence: number;
  payloadFingerprint: string;
}
export type Witness = WitnessBase &
  (
    | { operation: 'reserve_attempt'; result: AttemptReserved }
    | {
        operation: 'commit_attempt_receipt';
        attemptId: AttemptId;
        receipt: AttemptReceipt;
        result: ReceiptDelta;
      }
    | { operation: 'commit_observations'; result: ObservationDelta }
    | {
        operation: 'commit_status';
        responseUsable: boolean;
        attempted: boolean;
        result: { appliedCount: number; pendingCount: number };
      }
  );
export interface Outstanding {
  attemptId: AttemptId;
  sequence: number;
  maxBodyBytes: number;
  reservedAt: string;
  statusMemberCount: number | null;
  previousAttemptPossiblyDispatched: boolean | null;
}
export interface Progress {
  source: SourceKey;
  outstandingAttempt: Outstanding | null;
  lastStep: Witness | null;
}
export type Finalization =
  { kind: 'finished'; payloadFingerprint: string } | { kind: 'takeover' };
export type StoredRun = IngestionRun & {
  fence: Fence;
  admissionFingerprint: string;
  progress: readonly Progress[];
  finalization: Finalization | null;
};
export type StoredSource = SourceHealth & {
  lastPolicyFingerprint: string | null;
  retainedCount: number;
};

export function ingestionDocuments(db: Firestore) {
  const runs = db.collection('ingestionRuns');
  const sources = db.collection('ingestionSources');
  const vacancies = db.collection('ingestionVacancies');
  return {
    control: db.doc('ingestionControl/worker'),
    runs,
    source: (source: SourceKey) => sources.doc(source),
    vacancies,
  };
}

export function exactFields(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return Object.fromEntries(Object.entries(value));
}

export function parseStored<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return parsed.data;
}

function validated<T>(isValid: boolean, value: T): T {
  if (!isValid) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new IngestionRepositoryError('unusable_record');
  }
  return value;
}

function readCleanup(value: unknown): Cleanup {
  if (
    value !== null &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'clear'
  ) {
    exactFields(value, ['kind']);
    return { kind: 'clear' };
  }
  const { kind, reason } = exactFields(value, ['kind', 'reason']);
  return validated(kind === 'pending', {
    kind: 'pending',
    reason: parseStored(stopCodeSchema, reason),
  });
}

function readControlSourceMap(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new IngestionRepositoryError('unusable_record');
  }
  const keys = Object.keys(value);
  if (
    keys.length === 2 &&
    Object.hasOwn(value, 'jobicy') &&
    Object.hasOwn(value, 'himalayas')
  ) {
    return Object.fromEntries(Object.entries(value));
  }
  if (
    keys.length === 3 &&
    Object.hasOwn(value, 'jobicy') &&
    Object.hasOwn(value, 'himalayas') &&
    Object.hasOwn(value, 'greenhouse')
  ) {
    return Object.fromEntries(Object.entries(value));
  }
  if (
    keys.length === 4 &&
    Object.hasOwn(value, 'jobicy') &&
    Object.hasOwn(value, 'himalayas') &&
    Object.hasOwn(value, 'greenhouse') &&
    Object.hasOwn(value, 'ashby')
  ) {
    return Object.fromEntries(Object.entries(value));
  }
  return exactFields(value, SOURCES);
}

export function readControl(snapshot: DocumentSnapshot): Control | null {
  if (!snapshot.exists) {
    return null;
  }
  const data = exactFields(snapshot.data(), [
    'datasetId',
    'generation',
    'cleanup',
    'lease',
    'activeRunId',
    'firstAdmittedRunId',
    'retainedCounts',
    'deletionGaps',
    'pilotFingerprint',
    'admittedSlotMask',
  ]);
  const retainedCounts = readControlSourceMap(data.retainedCounts);
  const deletionGaps = readControlSourceMap(data.deletionGaps);
  const activeRunId = parseStored(
    ingestionUuidSchema.nullable(),
    data.activeRunId,
  );
  const firstAdmittedRunId = parseStored(
    ingestionUuidSchema.nullable(),
    data.firstAdmittedRunId,
  );
  let lease = null;
  if (data.lease !== null) {
    const fields = exactFields(data.lease, ['token', 'expiresAt']);
    lease = {
      token: parseStored(ingestionUuidSchema, fields.token),
      expiresAt: parseStored(ingestionInstantSchema, fields.expiresAt),
    };
  }
  return validated(
    data.pilotFingerprint === null &&
      data.admittedSlotMask === 0 &&
      (activeRunId === null || (lease !== null && firstAdmittedRunId !== null)),
    {
      datasetId: parseStored(ingestionUuidSchema, data.datasetId),
      generation: parseStored(ingestionCountSchema, data.generation),
      cleanup: readCleanup(data.cleanup),
      lease,
      activeRunId,
      firstAdmittedRunId,
      retainedCounts: {
        jobicy: parseStored(
          ingestionCountSchema.max(MAX_RECORDS.jobicy),
          retainedCounts.jobicy,
        ),
        himalayas: parseStored(
          ingestionCountSchema.max(MAX_RECORDS.himalayas),
          retainedCounts.himalayas,
        ),
        greenhouse: Object.hasOwn(retainedCounts, 'greenhouse')
          ? parseStored(
              ingestionCountSchema.max(MAX_RECORDS.greenhouse),
              retainedCounts.greenhouse,
            )
          : 0,
        ashby: Object.hasOwn(retainedCounts, 'ashby')
          ? parseStored(
              ingestionCountSchema.max(MAX_RECORDS.ashby),
              retainedCounts.ashby,
            )
          : 0,
        lever: Object.hasOwn(retainedCounts, 'lever')
          ? parseStored(
              ingestionCountSchema.max(MAX_RECORDS.lever),
              retainedCounts.lever,
            )
          : 0,
      },
      deletionGaps: {
        jobicy: boolean(deletionGaps.jobicy),
        himalayas: boolean(deletionGaps.himalayas),
        greenhouse: Object.hasOwn(deletionGaps, 'greenhouse')
          ? boolean(deletionGaps.greenhouse)
          : false,
        ashby: Object.hasOwn(deletionGaps, 'ashby')
          ? boolean(deletionGaps.ashby)
          : false,
        lever: Object.hasOwn(deletionGaps, 'lever')
          ? boolean(deletionGaps.lever)
          : false,
      },
      pilotFingerprint: null,
      admittedSlotMask: 0,
    },
  );
}

export function readFence(value: unknown): Fence {
  const data = exactFields(value, ['datasetId', 'generation', 'token']);
  return {
    datasetId: parseStored(ingestionUuidSchema, data.datasetId),
    generation: parseStored(ingestionCountSchema, data.generation),
    token: parseStored(ingestionUuidSchema, data.token),
  };
}

export function validateLease(value: unknown): Lease {
  const { expiresAt, ...fence } = exactFields(value, [
    'datasetId',
    'generation',
    'token',
    'expiresAt',
  ]);
  return {
    ...readFence(fence),
    expiresAt: parseStored(ingestionInstantSchema, expiresAt),
  };
}

export function sameFence(left: Fence, right: Fence): boolean {
  return (
    left.datasetId === right.datasetId &&
    left.generation === right.generation &&
    left.token === right.token
  );
}

export function sameAttempt(left: AttemptId, right: AttemptId): boolean {
  return (
    left.runId === right.runId &&
    left.source === right.source &&
    left.phase === right.phase &&
    left.requestOrdinal === right.requestOrdinal &&
    left.attemptNumber === right.attemptNumber
  );
}

function readOutstanding(value: unknown): Outstanding | null {
  if (value === null) {
    return null;
  }
  const data = exactFields(value, [
    'attemptId',
    'sequence',
    'maxBodyBytes',
    'reservedAt',
    'statusMemberCount',
    'previousAttemptPossiblyDispatched',
  ]);
  const attemptId = parseStored(attemptIdSchema, data.attemptId);
  const statusMemberCount = parseStored(
    ingestionCountSchema.min(1).max(100).nullable(),
    data.statusMemberCount,
  );
  const previousAttemptPossiblyDispatched =
    data.previousAttemptPossiblyDispatched === null
      ? null
      : boolean(data.previousAttemptPossiblyDispatched);
  return validated(
    (attemptId.phase === 'feed') === (statusMemberCount === null) &&
      (attemptId.phase === 'feed' || attemptId.attemptNumber === 1) ===
        (previousAttemptPossiblyDispatched === null),
    {
      attemptId,
      sequence: parseStored(ingestionCountSchema, data.sequence),
      maxBodyBytes: parseStored(ingestionCountSchema.min(1), data.maxBodyBytes),
      reservedAt: parseStored(ingestionInstantSchema, data.reservedAt),
      statusMemberCount,
      previousAttemptPossiblyDispatched,
    },
  );
}

function readWitness(value: unknown): Witness | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || !('operation' in value)) {
    throw new IngestionRepositoryError('unusable_record');
  }
  const shared = ['sequence', 'payloadFingerprint', 'operation', 'result'];
  if (value.operation === 'commit_attempt_receipt') {
    shared.push('attemptId', 'receipt');
  } else if (value.operation === 'commit_status') {
    shared.push('responseUsable', 'attempted');
  }
  const data = exactFields(value, shared);
  const sequence = parseStored(ingestionCountSchema, data.sequence);
  const payloadFingerprint = parseStored(
    ingestionHashSchema,
    data.payloadFingerprint,
  );
  const common = { sequence, payloadFingerprint };
  switch (value.operation) {
    case 'reserve_attempt': {
      const { ok, attemptId, maxBodyBytes } = exactFields(data.result, [
        'ok',
        'attemptId',
        'maxBodyBytes',
      ]);
      return validated(ok === true, {
        ...common,
        operation: value.operation,
        result: {
          ok: true,
          attemptId: parseStored(attemptIdSchema, attemptId),
          maxBodyBytes: parseStored(ingestionCountSchema.min(1), maxBodyBytes),
        },
      });
    }
    case 'commit_attempt_receipt': {
      const { feedBytes, statusBytes, retryNotBefore } = exactFields(
        data.result,
        ['feedBytes', 'statusBytes', 'retryNotBefore'],
      );
      const receipt = parseStored(attemptReceiptSchema, data.receipt);
      const attemptId = parseStored(attemptIdSchema, data.attemptId);
      const result = {
        feedBytes: parseStored(ingestionCountSchema, feedBytes),
        statusBytes: parseStored(ingestionCountSchema, statusBytes),
        retryNotBefore: parseStored(
          ingestionInstantSchema.nullable(),
          retryNotBefore,
        ),
      };
      return validated(
        result.feedBytes ===
          (attemptId.phase === 'feed' ? receipt.bytesRead : 0) &&
          result.statusBytes ===
            (attemptId.phase === 'status' ? receipt.bytesRead : 0) &&
          (receipt.retryNotBefore === null ||
            (result.retryNotBefore !== null &&
              result.retryNotBefore >= receipt.retryNotBefore)),
        { ...common, operation: value.operation, attemptId, receipt, result },
      );
    }
    case 'commit_status': {
      const { appliedCount, pendingCount } = exactFields(data.result, [
        'appliedCount',
        'pendingCount',
      ]);
      const result = {
        appliedCount: parseStored(ingestionCountSchema, appliedCount),
        pendingCount: parseStored(ingestionCountSchema, pendingCount),
      };
      const size = result.appliedCount + result.pendingCount;
      return validated(size > 0 && size <= 25, {
        ...common,
        operation: value.operation,
        responseUsable: boolean(data.responseUsable),
        attempted: boolean(data.attempted),
        result,
      });
    }
    case 'commit_observations': {
      const { fetched, committed, capacityDeferredRecords } = exactFields(
        data.result,
        ['fetched', 'committed', 'capacityDeferredRecords'],
      );
      return {
        ...common,
        operation: value.operation,
        result: {
          fetched: parseStored(fetchedDeltaSchema, fetched),
          committed: parseStored(committedDeltaSchema, committed),
          capacityDeferredRecords: parseStored(
            ingestionCountSchema,
            capacityDeferredRecords,
          ),
        },
      };
    }
    default:
      throw new IngestionRepositoryError('unusable_record');
  }
}

function readProgress(value: unknown, runId: string): Progress {
  const { source, outstandingAttempt, lastStep } = exactFields(value, [
    'source',
    'outstandingAttempt',
    'lastStep',
  ]);
  const parsedSource = parseStored(sourceKeySchema, source);
  const outstanding = readOutstanding(outstandingAttempt);
  const witness = readWitness(lastStep);
  const attempt =
    witness?.operation === 'commit_attempt_receipt' ? witness.attemptId : null;
  if (witness?.operation === 'reserve_attempt') {
    validated(
      outstanding !== null &&
        sameAttempt(outstanding.attemptId, witness.result.attemptId) &&
        outstanding.maxBodyBytes === witness.result.maxBodyBytes &&
        outstanding.sequence === witness.sequence,
      undefined,
    );
  } else {
    validated(outstanding === null, undefined);
  }
  const boundAttempt = outstanding?.attemptId ?? attempt;
  return validated(
    boundAttempt === null ||
      (boundAttempt.runId === runId && boundAttempt.source === parsedSource),
    {
      source: parsedSource,
      outstandingAttempt: outstanding,
      lastStep: witness,
    },
  );
}

function readFinalization(value: unknown): Finalization | null {
  if (value === null) {
    return null;
  }
  if (
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'takeover'
  ) {
    exactFields(value, ['kind']);
    return { kind: 'takeover' };
  }
  const { kind, payloadFingerprint } = exactFields(value, [
    'kind',
    'payloadFingerprint',
  ]);
  return validated(kind === 'finished', {
    kind: 'finished',
    payloadFingerprint: parseStored(ingestionHashSchema, payloadFingerprint),
  });
}

export function readRun(
  snapshot: DocumentSnapshot,
  datasetId: string,
): StoredRun | null {
  if (!snapshot.exists) {
    return null;
  }
  const {
    fence: rawFence,
    admissionFingerprint,
    progress: rawProgress,
    finalization: rawFinalization,
    ...summary
  } = snapshot.data() ?? {};
  const run = parseStored(ingestionRunSchema, summary);
  const fence = readFence(rawFence);
  const finalization = readFinalization(rawFinalization);
  if (!Array.isArray(rawProgress) || rawProgress.length !== 1) {
    throw new IngestionRepositoryError('unusable_record');
  }
  const progress = readProgress(rawProgress[0], run.id);
  const lastStep = progress.lastStep;
  if (lastStep?.operation === 'commit_attempt_receipt') {
    const { attemptId, receipt, sequence, payloadFingerprint } = lastStep;
    const expected = hashIngestionJson([
      'ingestion-step-v1',
      fence.datasetId,
      fence.generation,
      fence.token,
      run.id,
      attemptId.source,
      sequence,
      'commit_attempt_receipt',
      [
        [attemptId.phase, attemptId.requestOrdinal, attemptId.attemptNumber],
        [
          receipt.outcome,
          receipt.failure,
          receipt.status,
          receipt.bytesRead,
          receipt.retryNotBefore,
        ],
      ],
    ]);
    validated(
      expected === payloadFingerprint &&
        lastStep.result.feedBytes <= run.sources[0].feedBytes &&
        lastStep.result.statusBytes <= run.sources[0].statusBytes,
      undefined,
    );
  }
  return validated(
    run.id === snapshot.id &&
      fence.datasetId === datasetId &&
      progress.source === run.sources[0].source &&
      (run.result === 'running') === (finalization === null) &&
      (run.result === 'interrupted') === (finalization?.kind === 'takeover') &&
      Buffer.byteLength(JSON.stringify(snapshot.data())) <= 16 * 1024,
    {
      ...run,
      fence,
      admissionFingerprint: parseStored(
        ingestionHashSchema,
        admissionFingerprint,
      ),
      progress: [progress],
      finalization,
    },
  );
}

export function publicRun(run: StoredRun): IngestionRun {
  const {
    fence: _fence,
    admissionFingerprint: _admission,
    progress: _progress,
    finalization: _finalization,
    ...summary
  } = run;
  return summary;
}

export function emptySource(source: SourceKey): StoredSource {
  const track = {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastUsefulPartialAt: null,
    consecutiveFailures: 0,
    lastErrorClass: null,
    retryNotBefore: null,
  };
  return {
    source,
    collection: { ...track },
    status: { ...track },
    consecutiveOperationalFailures: 0,
    blockedReason: null,
    suspensionReason: null,
    retryReceiptUncertain: null,
    statusApplication: { batch: null, recoveryRequired: false },
    lastPolicyFingerprint: null,
    retainedCount: 0,
  };
}

export function readSource(
  snapshot: DocumentSnapshot,
  source: SourceKey,
): StoredSource | null {
  if (!snapshot.exists) {
    return null;
  }
  const { lastPolicyFingerprint, retainedCount, ...health } =
    snapshot.data() ?? {};
  const value = parseStored(sourceHealthSchema, health);
  return validated(value.source === source && source === snapshot.id, {
    ...value,
    lastPolicyFingerprint: parseStored(
      ingestionHashSchema.nullable(),
      lastPolicyFingerprint,
    ),
    retainedCount: parseStored(
      ingestionCountSchema.max(MAX_RECORDS[source]),
      retainedCount,
    ),
  });
}

export function publicHealth(source: StoredSource): SourceHealth {
  const {
    lastPolicyFingerprint: _policy,
    retainedCount: _count,
    ...health
  } = source;
  return health;
}
