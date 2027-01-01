import {
  sourceSettingsSchema,
  type RuntimeConfig,
  type SourceKey,
  type SourcePolicy,
  type SourceSettings,
  type VacancyObservation,
  type WorkerPrefilter,
} from '@job-scout/core';
import type { AttemptRequest } from './http-contracts.ts';
import type { SourceErrorCode } from './source-error.ts';

export type SettingsFor<S extends SourceKey> = Extract<
  SourceSettings,
  { source: S }
>;

export interface SourceConfigSnapshot {
  filters: SourceSettings['filters'];
  budgets: SourceSettings['budgets'];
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
}

export type EffectiveSourceSettings =
  | {
      kind: 'fixture_ready';
      source: 'jobicy';
      mode: 'offline' | 'live_integration';
      enabled: true;
      policyState: 'allowed';
      policyRevision: string;
      blockReason: null;
      settings: SettingsFor<'jobicy'>;
      snapshot: SourceConfigSnapshot;
      prefilter?: WorkerPrefilter | undefined;
    }
  | {
      kind: 'fixture_ready';
      source: 'himalayas';
      mode: 'offline' | 'live_integration';
      enabled: true;
      policyState: 'allowed';
      policyRevision: string;
      blockReason: null;
      settings: SettingsFor<'himalayas'>;
      snapshot: SourceConfigSnapshot;
      prefilter?: WorkerPrefilter | undefined;
    }
  | {
      kind: 'fixture_ready';
      source: 'greenhouse';
      mode: 'offline' | 'live_integration';
      enabled: true;
      policyState: 'allowed';
      policyRevision: string;
      blockReason: null;
      settings: SettingsFor<'greenhouse'>;
      snapshot: SourceConfigSnapshot;
      prefilter?: WorkerPrefilter | undefined;
    }
  | {
      kind: 'fixture_ready';
      source: 'ashby';
      mode: 'offline' | 'live_integration';
      enabled: true;
      policyState: 'allowed';
      policyRevision: string;
      blockReason: null;
      settings: SettingsFor<'ashby'>;
      snapshot: SourceConfigSnapshot;
      prefilter?: WorkerPrefilter | undefined;
    }
  | {
      kind: 'fixture_ready';
      source: 'lever';
      mode: 'offline' | 'live_integration';
      enabled: true;
      policyState: 'allowed';
      policyRevision: string;
      blockReason: null;
      settings: SettingsFor<'lever'>;
      snapshot: SourceConfigSnapshot;
      prefilter?: WorkerPrefilter | undefined;
    }
  | {
      kind: 'blocked';
      source: SourceKey;
      mode: RuntimeConfig['providerMode'];
      enabled: boolean;
      policyState: 'missing' | 'expired' | 'blocked' | 'unresolved' | 'allowed';
      policyRevision: string | null;
      blockReason:
        | 'source_disabled'
        | 'policy_missing'
        | 'policy_expired'
        | 'policy_blocked'
        | 'policy_unresolved'
        | 'live_mode_blocked';
      settings: SourceSettings;
      snapshot: SourceConfigSnapshot;
    }
  | {
      kind: 'unavailable';
      source: SourceKey;
      mode: RuntimeConfig['providerMode'];
      enabled: null;
      policyState: null;
      policyRevision: null;
      blockReason: 'unsupported_source' | 'invalid_settings';
      settings: null;
      snapshot: null;
    };

type PolicyState = NonNullable<EffectiveSourceSettings['policyState']>;
type BlockReason = Extract<
  EffectiveSourceSettings,
  { kind: 'blocked' }
>['blockReason'];

function classifyPolicy(policy: SourcePolicy | null, now: string): PolicyState {
  if (policy === null) {
    return 'missing';
  }
  if (now >= policy.validUntil) {
    return 'expired';
  }

  const decisions = [
    policy.collect,
    policy.status,
    policy.store,
    policy.display,
    policy.measure,
  ];
  if (decisions.includes('blocked')) {
    return 'blocked';
  }
  if (decisions.includes('unresolved')) {
    return 'unresolved';
  }
  return 'allowed';
}

function snapshotPolicy(
  policy: SourcePolicy | null,
): SourceConfigSnapshot['policy'] {
  if (policy === null) {
    return null;
  }
  return {
    references: policy.references.map((reference) =>
      reference.replace(/[?#].*$/u, ''),
    ),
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
  };
}

function unavailable(
  source: SourceKey,
  mode: RuntimeConfig['providerMode'],
  blockReason: Extract<
    EffectiveSourceSettings,
    { kind: 'unavailable' }
  >['blockReason'],
): EffectiveSourceSettings {
  return {
    kind: 'unavailable',
    source,
    mode,
    enabled: null,
    policyState: null,
    policyRevision: null,
    blockReason,
    settings: null,
    snapshot: null,
  };
}

export function resolveSourceSettings({
  runtime,
  source,
  settings: input,
  now,
}: {
  runtime: RuntimeConfig;
  source: SourceKey;
  settings: unknown;
  now: string;
}): EffectiveSourceSettings {
  const mode = runtime.providerMode;
  const parsed = sourceSettingsSchema.safeParse(input);
  if (!parsed.success || parsed.data.source !== source) {
    return unavailable(source, mode, 'invalid_settings');
  }

  const settings = parsed.data;
  const { enabled, policy, budgets, filters } = settings;
  const policyState = classifyPolicy(policy, now);
  const snapshot = {
    filters: { ...filters },
    budgets: { ...budgets },
    policy: snapshotPolicy(policy),
  };
  const permittedMode =
    mode === 'offline' ||
    (mode === 'live_integration' && runtime.environment === 'production');
  if (
    enabled &&
    policy !== null &&
    policyState === 'allowed' &&
    permittedMode
  ) {
    if (settings.source === 'jobicy') {
      return {
        kind: 'fixture_ready',
        source: 'jobicy',
        mode,
        enabled,
        policyState,
        policyRevision: policy.revision,
        blockReason: null,
        settings,
        snapshot,
      };
    }
    if (settings.source === 'himalayas') {
      return {
        kind: 'fixture_ready',
        source: 'himalayas',
        mode,
        enabled,
        policyState,
        policyRevision: policy.revision,
        blockReason: null,
        settings,
        snapshot,
      };
    }
    if (settings.source === 'greenhouse') {
      return {
        kind: 'fixture_ready',
        source: 'greenhouse',
        mode,
        enabled,
        policyState,
        policyRevision: policy.revision,
        blockReason: null,
        settings,
        snapshot,
      };
    }
    if (settings.source === 'ashby') {
      return {
        kind: 'fixture_ready',
        source: 'ashby',
        mode,
        enabled,
        policyState,
        policyRevision: policy.revision,
        blockReason: null,
        settings,
        snapshot,
      };
    }
    return {
      kind: 'fixture_ready',
      source: 'lever',
      mode,
      enabled,
      policyState,
      policyRevision: policy.revision,
      blockReason: null,
      settings,
      snapshot,
    };
  }

  let blockReason: BlockReason = 'live_mode_blocked';
  if (!enabled) {
    blockReason = 'source_disabled';
  } else if (policyState !== 'allowed') {
    blockReason = `policy_${policyState}`;
  }
  return {
    kind: 'blocked',
    source,
    mode,
    enabled,
    policyState,
    policyRevision: policy?.revision ?? null,
    blockReason,
    settings,
    snapshot,
  };
}

export interface SourceError {
  kind: string;
}

export type SourceGet = (
  request: AttemptRequest,
) => Promise<
  | { ok: true; body: Uint8Array; headersAt: string }
  | { ok: false; error: SourceError; httpStatus: number | null }
>;

export type PageCursor =
  { kind: 'opaque'; value: string } | { kind: 'page'; value: number };

export type ItemResult =
  | { ok: true; observation: VacancyObservation }
  | { ok: false; diagnostic: VacancyObservation['diagnostics'][number] };

export type PageResult =
  | {
      ok: true;
      returnedCount: number;
      items: ItemResult[];
      next: PageCursor | null;
      skippedBoardError?: SourceErrorCode;
      detailFetchesUsed?: number;
    }
  | {
      ok: false;
      returnedCount: number | null;
      error: { kind: SourceErrorCode };
    };

export interface FeedPageInput<S extends SourceKey> {
  settings: SettingsFor<S>;
  cursor: PageCursor | null;
  remainingItems: number;
  observedAt: string;
  runId: string;
  policyRevision: string;
  prefilter?: WorkerPrefilter | undefined;
}

export interface FeedSourceAdapter<S extends SourceKey> {
  key: S;
  readPage(input: FeedPageInput<S>, get: SourceGet): Promise<PageResult>;
}
