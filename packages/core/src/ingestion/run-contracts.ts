import { z } from 'zod';
import {
  attemptFailureSchema,
  attemptIdSchema,
  sourceKeySchema,
  type AttemptId,
  type SourceKey,
} from './attempt.ts';
import {
  statusApplicationSchema,
  type StatusApplication,
} from './run-evidence.ts';
import {
  ashbyBudgetsSchema,
  ashbyFiltersSchema,
  greenhouseBudgetsSchema,
  greenhouseFiltersSchema,
  himalayasBudgetsSchema,
  himalayasFiltersSchema,
  jobicyBudgetsSchema,
  jobicyFiltersSchema,
  leverBudgetsSchema,
  leverFiltersSchema,
  sourcePolicySchema,
  type SourcePolicy,
  type SourceSettings,
} from './source-settings.ts';
import { instantSchema, nonblankText } from './values.ts';

export type Instant = string;
export type UUID = string;
export type Hash = string;
export type Count = number;
type SourceFilters = SourceSettings['filters'];
type SourceBudgets = SourceSettings['budgets'];

export const sourceErrorCodeSchema = z.enum([
  ...attemptFailureSchema.options,
  'invalid_envelope',
  'over_delivery',
  'invalid_cursor',
  'cursor_rejected',
  'access_denied',
  'rate_limit',
  'provider_unavailable',
  'http_error',
  'item_cap',
  'attempt_cap',
  'byte_cap',
  'time_cap',
  'repeated_cursor',
  'repeated_page',
]);
export const stopCodeSchema = z.enum([
  ...sourceErrorCodeSchema.options,
  'exhausted',
  'overlap',
  'lease_lost',
  'invalid_input',
  'invalid_query',
  'unusable_record',
  'storage_failure',
  'commit_uncertain',
  'step_conflict',
  'interrupted',
  'blocked',
  'source_disabled',
  'policy_missing',
  'policy_expired',
  'policy_blocked',
  'policy_unresolved',
  'live_mode_blocked',
  'unsupported_source',
  'invalid_settings',
  'cleanup_pending',
  'firestore_cap',
  'page_cap',
  'capacity',
  'history_capacity',
  'rate_wait',
  'spacing_wait',
]);
export type StopCode = z.infer<typeof stopCodeSchema>;

export type WorkOutcome =
  | 'success'
  | 'bounded'
  | 'partial'
  | 'failed'
  | 'deferred'
  | 'cancelled'
  | 'not_applicable';
export type RunState =
  'running' | 'success' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
export type ErrorClass =
  | 'transport'
  | 'timeout'
  | 'provider'
  | 'invalid_response'
  | 'storage'
  | 'access';

export interface FetchedDelta {
  pages: Count;
  recordsReturned: Count;
  validatedFeedObservations: Count;
  invalidItems: Count;
  repeatItems: Count;
}
export interface CommittedDelta {
  newRecords: Count;
  modifiedRecords: Count;
  unchangedRecords: Count;
  dateOnlyRecords: Count;
  duplicatePairs: Count;
  openChecks: Count;
  closedChecks: Count;
  unknownChecks: Count;
}

export interface SafeSettings {
  kind: 'fixture_ready' | 'blocked' | 'unavailable';
  enabled: boolean | null;
  policyState:
    'allowed' | 'blocked' | 'unresolved' | 'expired' | 'missing' | null;
  policyRevision: string | null;
  blockReason: StopCode | null;
  snapshot: {
    filters: SourceFilters;
    budgets: SourceBudgets;
    policy: Pick<
      SourcePolicy,
      | 'references'
      | 'verifiedOn'
      | 'validUntil'
      | 'scope'
      | 'collect'
      | 'status'
      | 'store'
      | 'display'
      | 'measure'
      | 'export'
      | 'ai'
      | 'retention'
      | 'retainNonIdentifyingAggregates'
    > | null;
  } | null;
}
export type SourceRunResult = FetchedDelta &
  CommittedDelta & {
    source: SourceKey;
    effectiveSettings: SafeSettings;
    collectionOutcome: WorkOutcome;
    statusOutcome: WorkOutcome;
    stopCodes: readonly StopCode[];
    feedAttempts: Count;
    statusAttempts: Count;
    retryAttempts: Count;
    feedBytes: Count;
    statusBytes: Count;
    pendingStatusCount: Count;
    deferredFeedCount: Count | null;
    accountingIncomplete: boolean;
  };
export interface IngestionRun {
  id: UUID;
  mode: 'offline';
  startedAt: Instant;
  endedAt: Instant | null;
  pilotId: null;
  slotId: null;
  result: RunState;
  sources: readonly SourceRunResult[];
}

export interface HealthTrack {
  lastAttemptAt: Instant | null;
  lastSuccessAt: Instant | null;
  lastUsefulPartialAt: Instant | null;
  consecutiveFailures: Count;
  lastErrorClass: ErrorClass | null;
  retryNotBefore: Instant | null;
}
export interface SourceHealth {
  source: SourceKey;
  collection: HealthTrack;
  status: HealthTrack;
  consecutiveOperationalFailures: Count;
  blockedReason: 'access_denied' | null;
  suspensionReason: 'operational_failures' | null;
  retryReceiptUncertain: AttemptId | null;
  statusApplication: StatusApplication;
}

export const ingestionCountSchema = z.int().nonnegative();
export const ingestionHashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const ingestionInstantSchema = instantSchema;
export const ingestionUuidSchema = z.uuid();
const count = ingestionCountSchema;
export const workOutcomeSchema = z.enum([
  'success',
  'bounded',
  'partial',
  'failed',
  'deferred',
  'cancelled',
  'not_applicable',
]);
export const errorClassSchema = z.enum([
  'transport',
  'timeout',
  'provider',
  'invalid_response',
  'storage',
  'access',
]);
const runStateSchema = z.enum([
  'running',
  'success',
  'partial',
  'failed',
  'cancelled',
  'interrupted',
]);

const policy = sourcePolicySchema.shape;
const safePolicySchema = z
  .strictObject({
    references: policy.references,
    verifiedOn: policy.verifiedOn,
    validUntil: policy.validUntil,
    scope: policy.scope,
    collect: policy.collect,
    status: policy.status,
    store: policy.store,
    display: policy.display,
    measure: policy.measure,
    export: policy.export,
    ai: policy.ai,
    retention: policy.retention,
    retainNonIdentifyingAggregates: policy.retainNonIdentifyingAggregates,
  })
  .refine((policy) => {
    if (!policy.references.every((reference) => !/[?#]/u.test(reference))) {
      return false;
    }
    if (policy.retention === 'himalayas_expiring') {
      return sourcePolicySchema.safeParse({
        ...policy,
        source: 'himalayas',
        revision: 'snapshot',
        attribution: { name: 'Himalayas', url: 'https://himalayas.app/' },
      }).success;
    }
    if (policy.retention === 'greenhouse_curated') {
      return sourcePolicySchema.safeParse({
        ...policy,
        source: 'greenhouse',
        revision: 'snapshot',
        attribution: { name: 'Greenhouse', url: 'https://www.greenhouse.com/' },
      }).success;
    }
    if (policy.retention === 'ashby_curated') {
      return sourcePolicySchema.safeParse({
        ...policy,
        source: 'ashby',
        revision: 'snapshot',
        attribution: { name: 'Ashby', url: 'https://www.ashbyhq.com/' },
      }).success;
    }
    if (policy.retention === 'lever_curated') {
      return sourcePolicySchema.safeParse({
        ...policy,
        source: 'lever',
        revision: 'snapshot',
        attribution: { name: 'Lever', url: 'https://www.lever.co/' },
      }).success;
    }
    return sourcePolicySchema.safeParse({
      ...policy,
      source: 'jobicy',
      revision: 'snapshot',
      attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
    }).success;
  });

const snapshotSchema = z.strictObject({
  filters: z.union([
    jobicyFiltersSchema,
    himalayasFiltersSchema,
    greenhouseFiltersSchema,
    ashbyFiltersSchema,
    leverFiltersSchema,
  ]),
  budgets: z.union([
    jobicyBudgetsSchema,
    himalayasBudgetsSchema,
    greenhouseBudgetsSchema,
    ashbyBudgetsSchema,
    leverBudgetsSchema,
  ]),
  policy: safePolicySchema.nullable(),
});

const policyRevisionSchema = nonblankText(64);
const policyState = z.enum([
  'allowed',
  'blocked',
  'unresolved',
  'expired',
  'missing',
]);
function allowedPolicy(value: SourcePolicy['collect'][]): boolean {
  return value.every((decision) => decision === 'allowed');
}

export const safeSettingsSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fixture_ready'),
    enabled: z.literal(true),
    policyState: z.literal('allowed'),
    policyRevision: policyRevisionSchema,
    blockReason: z.null(),
    snapshot: snapshotSchema.extend({
      policy: safePolicySchema.refine(
        ({ collect, status, store, display, measure }) =>
          allowedPolicy([collect, status, store, display, measure]),
      ),
    }),
  }),
  z
    .strictObject({
      kind: z.literal('blocked'),
      enabled: z.boolean(),
      policyState,
      policyRevision: policyRevisionSchema.nullable(),
      blockReason: z.enum([
        'source_disabled',
        'policy_missing',
        'policy_expired',
        'policy_blocked',
        'policy_unresolved',
        'live_mode_blocked',
      ]),
      snapshot: snapshotSchema,
    })
    .refine(
      ({ enabled, policyState, policyRevision, blockReason, snapshot }) =>
        (snapshot.policy === null) === (policyRevision === null) &&
        (snapshot.policy === null) === (policyState === 'missing') &&
        blockReason ===
          (enabled ? policyBlock(policyState) : 'source_disabled'),
    ),
  z.strictObject({
    kind: z.literal('unavailable'),
    enabled: z.null(),
    policyState: z.null(),
    policyRevision: z.null(),
    blockReason: z.enum(['unsupported_source', 'invalid_settings']),
    snapshot: z.null(),
  }),
]);

function policyBlock(state: z.infer<typeof policyState>): StopCode {
  return state === 'allowed' ? 'live_mode_blocked' : `policy_${state}`;
}

const fetchedFields = {
  pages: count,
  recordsReturned: count,
  validatedFeedObservations: count,
  invalidItems: count,
  repeatItems: count,
};
export const fetchedDeltaSchema = z
  .strictObject(fetchedFields)
  .refine(
    ({
      pages,
      recordsReturned,
      validatedFeedObservations,
      invalidItems,
      repeatItems,
    }) =>
      pages <= 1 &&
      invalidItems <= recordsReturned - validatedFeedObservations &&
      repeatItems <= validatedFeedObservations,
  );

export const committedDeltaSchema = z.strictObject({
  newRecords: count,
  modifiedRecords: count,
  unchangedRecords: count,
  dateOnlyRecords: count,
  duplicatePairs: count,
  openChecks: count,
  closedChecks: count,
  unknownChecks: count,
});

const schedulingPriority: readonly (readonly StopCode[])[] = [
  ['cancelled'],
  [
    'access_denied',
    'blocked',
    'source_disabled',
    'policy_missing',
    'policy_expired',
    'policy_blocked',
    'policy_unresolved',
    'live_mode_blocked',
    'cleanup_pending',
  ],
  ['time_cap'],
  ['firestore_cap'],
  ['attempt_cap', 'page_cap', 'item_cap', 'capacity', 'history_capacity'],
  ['byte_cap'],
  ['rate_wait', 'spacing_wait'],
];

export const stopCodesSchema = z
  .array(stopCodeSchema)
  .max(16)
  .refine((codes) => {
    if (new Set(codes).size !== codes.length) {
      return false;
    }
    let precedingPriority = -1;
    for (const code of codes) {
      const priority = schedulingPriority.findIndex((bucket) =>
        bucket.includes(code),
      );
      if (priority < 0) {
        continue;
      }
      if (priority < precedingPriority) {
        return false;
      }
      precedingPriority = priority;
    }
    return true;
  });

export const sourceRunResultSchema = z
  .strictObject({
    ...fetchedFields,
    ...committedDeltaSchema.shape,
    source: sourceKeySchema,
    effectiveSettings: safeSettingsSchema,
    collectionOutcome: workOutcomeSchema,
    statusOutcome: workOutcomeSchema,
    stopCodes: stopCodesSchema,
    feedAttempts: count,
    statusAttempts: count,
    retryAttempts: count,
    feedBytes: count,
    statusBytes: count,
    pendingStatusCount: count,
    deferredFeedCount: count.nullable(),
    accountingIncomplete: z.boolean(),
  })
  .refine(
    (source) =>
      source.invalidItems <=
        source.recordsReturned - source.validatedFeedObservations &&
      source.repeatItems <= source.validatedFeedObservations &&
      source.retryAttempts <=
        Math.floor((source.feedAttempts + source.statusAttempts) / 2),
  );

export const ingestionRunSchema = z
  .strictObject({
    id: ingestionUuidSchema,
    mode: z.literal('offline'),
    startedAt: instantSchema,
    endedAt: instantSchema.nullable(),
    pilotId: z.null(),
    slotId: z.null(),
    result: runStateSchema,
    sources: z.tuple([sourceRunResultSchema]),
  })
  .refine(({ result, startedAt, endedAt }) => {
    if (result === 'running') {
      return endedAt === null;
    }
    return endedAt !== null && endedAt >= startedAt;
  });

const healthTrackSchema = z.strictObject({
  lastAttemptAt: instantSchema.nullable(),
  lastSuccessAt: instantSchema.nullable(),
  lastUsefulPartialAt: instantSchema.nullable(),
  consecutiveFailures: count,
  lastErrorClass: errorClassSchema.nullable(),
  retryNotBefore: instantSchema.nullable(),
});
export const sourceHealthSchema = z
  .strictObject({
    source: sourceKeySchema,
    collection: healthTrackSchema,
    status: healthTrackSchema,
    consecutiveOperationalFailures: count,
    blockedReason: z.literal('access_denied').nullable(),
    suspensionReason: z.literal('operational_failures').nullable(),
    retryReceiptUncertain: attemptIdSchema.nullable(),
    statusApplication: statusApplicationSchema,
  })
  .refine(({ source, retryReceiptUncertain, statusApplication }) => {
    return (
      (retryReceiptUncertain === null ||
        retryReceiptUncertain.source === source) &&
      (statusApplication.batch === null ||
        statusApplication.batch.id.source === source)
    );
  });
