import type { SourceHealth, StopCode } from '@job-scout/core';
import type { Lease, StatusBatchContext } from '@job-scout/firestore';
import type { EffectiveSourceSettings, SourceGet } from './config.ts';
import { runDurableAttempt, type FeedAttempts } from './run-attempt.ts';
import type { RunIngestionDeps } from './run-contracts.ts';
import { sourceErrorSchema } from './source-error.ts';

export function bindStatusGet({
  deps,
  lease,
  runId,
  signal,
  settings,
  deadlineMs,
  feedState,
  health,
}: {
  deps: RunIngestionDeps;
  lease: Lease;
  runId: string;
  signal: AbortSignal;
  settings: Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>;
  deadlineMs: number;
  feedState: FeedAttempts | null;
  health: SourceHealth | undefined;
}) {
  const { budgets, policy } = settings.settings;
  const state: FeedAttempts = {
    sequence: feedState?.sequence ?? 0,
    count: 0,
    bytes: 0,
    lastStartMs: feedState?.lastStartMs ?? null,
    retryNotBefore: health?.status.retryNotBefore ?? null,
  };
  let stop: { reason: StopCode; applyPending: boolean } | null = null;
  function deny(reason: StopCode, applyPending: boolean) {
    stop = { reason, applyPending };
    const error = sourceErrorSchema.safeParse({ kind: reason });
    return {
      ok: false as const,
      error: error.success ? error.data : { kind: 'transport' as const },
      httpStatus: null,
    };
  }

  function gate(): StopCode | null {
    if (signal.aborted) {
      return 'cancelled';
    }
    const now = deps.now();
    if (now >= lease.expiresAt) {
      return 'lease_lost';
    }
    if (deps.elapsedMs() >= deadlineMs) {
      return 'time_cap';
    }
    if (policy === null || now >= policy.validUntil) {
      return 'policy_expired';
    }
    return health?.blockedReason ?? null;
  }

  function getForBatch(batch: StatusBatchContext): SourceGet {
    return async (request) => {
      stop = null;
      let eligibleAt = 0;
      let attempted = false;
      let responseStatus: number | null = null;
      for (const attemptNumber of [1, 2] as const) {
        const blocked = gate();
        if (blocked !== null) {
          return deny(blocked, attempted);
        }
        if (
          attemptNumber > 1 + budgets.maxRetries ||
          state.count >= budgets.maxStatusAttempts ||
          state.count + (feedState?.count ?? 0) >= budgets.maxAttempts
        ) {
          return deny('attempt_cap', attempted);
        }
        const maxBodyBytes = Math.min(
          budgets.maxStatusBodyBytes,
          budgets.maxStatusBytes - state.bytes,
          budgets.maxBytes - state.bytes - (feedState?.bytes ?? 0),
        );
        if (maxBodyBytes <= 0) {
          return deny('byte_cap', attempted);
        }
        const elapsed = deps.elapsedMs();
        const wait =
          Date.parse(state.retryNotBefore ?? deps.now()) -
          Date.parse(deps.now());
        const rateAt = Math.max(eligibleAt, elapsed + Math.max(0, wait));
        const spacingAt =
          (state.lastStartMs ?? -Infinity) + budgets.minRequestSpacingMs;
        const earliest = Math.max(rateAt, spacingAt);
        if (earliest >= deadlineMs) {
          return deny(
            rateAt >= spacingAt ? 'rate_wait' : 'spacing_wait',
            attempted,
          );
        }
        if (earliest > elapsed) {
          try {
            await deps.sleep(earliest - elapsed, signal);
          } catch {
            return deny(
              signal.aborted ? 'cancelled' : 'interrupted',
              attempted,
            );
          }
          if (
            state.retryNotBefore !== null &&
            state.retryNotBefore > deps.now()
          ) {
            return deny('rate_wait', attempted);
          }
          if (deps.elapsedMs() < earliest) {
            return deny(
              rateAt >= spacingAt ? 'rate_wait' : 'spacing_wait',
              attempted,
            );
          }
        }
        const afterWait = gate();
        if (afterWait !== null) {
          return deny(afterWait, attempted);
        }
        const entry = deps.elapsedMs();
        const remainingLeaseMs =
          Date.parse(lease.expiresAt) - Date.parse(deps.now());
        const reply = await runDurableAttempt({
          deps,
          state,
          lease,
          runId,
          signal,
          request,
          batch,
          requestOrdinal: batch.batchId.requestOrdinal,
          attemptNumber,
          maxBodyBytes,
          deadlineMs: Math.min(
            deadlineMs,
            entry + budgets.attemptTimeoutMs,
            entry + remainingLeaseMs,
          ),
          currentBlock: gate,
        });
        if (reply.kind === 'unconfirmed') {
          return deny(
            reply.uncertain ? 'commit_uncertain' : reply.reason,
            attempted && !reply.uncertain,
          );
        }
        const { result } = reply;
        attempted ||= result.kind !== 'not_dispatched';
        responseStatus = result.response?.status ?? responseStatus;
        if (reply.stop === null && result.kind === 'json_body') {
          return {
            ok: true,
            body: result.body,
            headersAt: result.response.headersAt,
          };
        }
        if (!reply.retryable || attemptNumber === 2) {
          const denied = deny(reply.stop ?? 'transport', attempted);
          return { ...denied, httpStatus: responseStatus };
        }
        const proposedJitter = deps.jitterMs();
        const jitter = Number.isFinite(proposedJitter)
          ? Math.min(250, Math.max(0, proposedJitter))
          : 0;
        eligibleAt = deps.elapsedMs() + 1_000 + jitter;
      }
      return deny('attempt_cap', attempted);
    };
  }

  return {
    getForBatch,
    nextSequence: () => state.sequence,
    advanceSequence() {
      state.sequence += 1;
    },
    dispatchStop: () => stop,
  };
}
