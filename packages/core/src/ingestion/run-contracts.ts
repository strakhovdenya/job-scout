import { z } from 'zod';
import type { AttemptFailure, AttemptId, SourceKey } from './attempt.ts';
import type { StatusApplication } from './run-evidence.ts';
import type { SourcePolicy, SourceSettings } from './source-settings.ts';

export type Instant = string;
export type UUID = string;
export type Hash = string;
export type Count = number;
type JobicyFilters = Extract<SourceSettings, { source: 'jobicy' }>['filters'];
type SourceBudgets = Extract<SourceSettings, { source: 'jobicy' }>['budgets'];

export type StopCode =
  | AttemptFailure
  | 'invalid_envelope'
  | 'over_delivery'
  | 'invalid_cursor'
  | 'cursor_rejected'
  | 'access_denied'
  | 'rate_limit'
  | 'provider_unavailable'
  | 'http_error'
  | 'item_cap'
  | 'attempt_cap'
  | 'byte_cap'
  | 'time_cap'
  | 'repeated_cursor'
  | 'repeated_page'
  | 'exhausted'
  | 'overlap'
  | 'lease_lost'
  | 'invalid_input'
  | 'invalid_query'
  | 'unusable_record'
  | 'storage_failure'
  | 'commit_uncertain'
  | 'step_conflict'
  | 'interrupted'
  | 'blocked'
  | 'source_disabled'
  | 'policy_missing'
  | 'policy_expired'
  | 'policy_blocked'
  | 'policy_unresolved'
  | 'live_mode_blocked'
  | 'unsupported_source'
  | 'invalid_settings'
  | 'cleanup_pending'
  | 'firestore_cap'
  | 'page_cap'
  | 'capacity'
  | 'history_capacity'
  | 'rate_wait'
  | 'spacing_wait';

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
    filters: JobicyFilters;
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

export const ingestionRunSchema = z.custom<IngestionRun>(() => {
  throw new Error('ingestionRunSchema is a test-session scaffold');
});

export const sourceRunResultSchema = z.custom<SourceRunResult>(() => {
  throw new Error('sourceRunResultSchema is a test-session scaffold');
});

export const sourceHealthSchema = z.custom<SourceHealth>(() => {
  throw new Error('sourceHealthSchema is a test-session scaffold');
});
