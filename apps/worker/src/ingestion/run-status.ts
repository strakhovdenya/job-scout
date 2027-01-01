import {
  stopCodeSchema,
  type Instant,
  type StatusMemberCheck,
  type StopCode,
  type UUID,
  type WorkOutcome,
} from '@job-scout/core';
import {
  withStatusOpportunity,
  type CommandResources,
  type Lease,
  type StatusBatchContext,
  type createIngestionRepository,
} from '@job-scout/firestore';
import type { EffectiveSourceSettings, SourceGet } from './config.ts';
import { feedConclusion } from './run-feed.ts';
import { jobicyFeedAdapter } from './sources/jobicy/jobicy.ts';

export interface StatusSyncResult {
  outcome: WorkOutcome;
  stopCodes: readonly StopCode[];
  appliedCount: number;
  pendingCount: number;
  recoveryRequired: boolean;
}

export interface StatusSyncDeps {
  repository: Pick<
    ReturnType<typeof createIngestionRepository>,
    | 'readHealth'
    | 'listStatusCandidates'
    | 'commitStatus'
    | 'finishStatusRecovery'
  >;
  getForBatch: (context: StatusBatchContext) => SourceGet;
  now: () => Instant;
  elapsedMs: () => number;
  deadlineMs: number;
  command?: CommandResources;
  nextSequence?: () => number;
  advanceSequence?: () => void;
  firstOrdinal?: number;
  respectCadence?: boolean;
  dispatchStop?: () => { reason: StopCode; applyPending: boolean } | null;
}

type Ready = Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>;

export async function synchronizeJobicyStatus(
  {
    lease,
    runId,
    settings,
    signal,
  }: { lease: Lease; runId: UUID; settings: Ready; signal: AbortSignal },
  deps: StatusSyncDeps,
): Promise<StatusSyncResult> {
  const { repository } = deps;
  const health = (await repository.readHealth()).find(
    (source) => source.source === 'jobicy',
  );
  let recoveryRequired = health?.statusApplication.recoveryRequired ?? false;
  let appliedCount = 0;
  let pendingCount = 0;
  let sequence = 0;
  function finish(reason: StopCode): StatusSyncResult {
    const { outcome } = feedConclusion([reason], appliedCount > 0).collection;
    return {
      outcome,
      stopCodes: [reason],
      appliedCount,
      pendingCount,
      recoveryRequired,
    };
  }

  function blocked(): StopCode | null {
    if (signal.aborted) {
      return 'cancelled';
    }
    const now = deps.now();
    const policy = settings.settings.policy;
    if (policy === null || now >= policy.validUntil) {
      return 'policy_expired';
    }
    if (policy.status !== 'allowed') {
      return 'policy_blocked';
    }
    if (now >= lease.expiresAt) {
      return 'lease_lost';
    }
    if (deps.elapsedMs() >= deps.deadlineMs) {
      return 'time_cap';
    }
    return health?.blockedReason ?? null;
  }

  const initialBlock = blocked();
  if (initialBlock !== null) {
    return finish(initialBlock);
  }
  if (health?.retryReceiptUncertain) {
    return finish('commit_uncertain');
  }
  const wait = health?.status.retryNotBefore;
  if (deps.dispatchStop === undefined && wait && wait > deps.now()) {
    return finish('rate_wait');
  }
  const observedAt = Date.parse(deps.now());
  const candidates = (await repository.listStatusCandidates('jobicy'))
    .filter(
      ({ lastStatusAttemptAt }) =>
        recoveryRequired ||
        !deps.respectCadence ||
        lastStatusAttemptAt === null ||
        observedAt - Date.parse(lastStatusAttemptAt) >=
          settings.settings.budgets.confirmationIntervalMs,
    )
    .sort(
      (a, b) =>
        (a.lastStatusAttemptAt ?? '').localeCompare(
          b.lastStatusAttemptAt ?? '',
        ) ||
        a.firstSeenAt.localeCompare(b.firstSeenAt) ||
        a.identity.recordId.localeCompare(b.identity.recordId),
    );
  for (let offset = 0; offset < candidates.length; offset += 100) {
    const stop = blocked();
    if (stop !== null) {
      return finish(stop);
    }
    if (offset >= 2800) {
      return finish('attempt_cap');
    }
    const records = candidates
      .slice(offset, offset + 100)
      .map(({ identity }) => identity);
    const requestedRecordIds = records.map(({ recordId }) => recordId);
    const batchId = {
      runId,
      source: 'jobicy' as const,
      requestOrdinal: (deps.firstOrdinal ?? 0) + offset / 100,
    };
    const applyBatch = async (): Promise<StopCode | 'continue'> => {
      const get = deps.getForBatch({ lease, batchId, requestedRecordIds });
      const checked = await jobicyFeedAdapter.checkStatus(
        {
          records,
          observedAt: deps.now(),
          runId,
          policyRevision: settings.policyRevision,
        },
        get,
      );
      const transport = deps.dispatchStop?.();
      if (transport && !transport.applyPending) {
        recoveryRequired ||= transport.reason === 'commit_uncertain';
        return transport.reason;
      }
      const afterRequest = blocked();
      if (afterRequest !== null) {
        recoveryRequired = true;
        return afterRequest;
      }
      const checks: readonly StatusMemberCheck[] = checked.ok
        ? checked.checks
        : requestedRecordIds.map((recordId) => ({
            recordId,
            kind: 'pending',
            reason: 'transport',
          }));
      for (let index = 0; index < checks.length; index += 25) {
        const stop = blocked();
        if (stop !== null) {
          recoveryRequired = true;
          return stop;
        }
        const result = await repository.commitStatus({
          lease,
          batchId,
          sequence: deps.nextSequence?.() ?? sequence,
          checks: checks.slice(index, index + 25),
        });
        if (result.kind === 'refused' || result.kind === 'uncertain') {
          recoveryRequired = true;
          return result.reason;
        }
        deps.advanceSequence?.();
        sequence += 1;
        appliedCount += result.delta.appliedCount;
        pendingCount += result.delta.pendingCount;
      }
      if (!checked.ok) {
        const code = stopCodeSchema.safeParse(checked.error.kind);
        return (
          transport?.reason ?? (code.success ? code.data : 'invalid_envelope')
        );
      }
      return 'continue';
    };
    const outcome =
      deps.command === undefined
        ? await applyBatch()
        : await withStatusOpportunity(deps.command, records.length, applyBatch);
    if (outcome !== 'continue') {
      return finish(outcome ?? 'firestore_cap');
    }
  }

  if (recoveryRequired && pendingCount === 0) {
    const result = await repository.finishStatusRecovery({
      lease,
      runId,
      source: 'jobicy',
      coveredIds: candidates.map(({ identity }) => identity.recordId),
    });
    if (result.kind === 'uncertain') {
      return finish('commit_uncertain');
    }
    recoveryRequired = result.kind === 'pending';
  }
  if (recoveryRequired || pendingCount > 0) {
    return finish('invalid_envelope');
  }
  return finish('exhausted');
}
