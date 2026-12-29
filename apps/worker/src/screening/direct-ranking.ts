import { randomUUID } from 'node:crypto';
import {
  prepareRankingDecisionsAttemptV1,
  runRankingDecisionsAttemptV1,
} from '@job-scout/agent';
import {
  hashIngestionJson,
  permitsSourceRanking,
  prepareRankingDecisionsInputV1,
  rankingDecisionsPins,
  sourceRankingCampaign,
  sourceRankingCompatibility,
  sourceRankingObservation,
  screeningLimits,
  type CandidateProfileV1,
  type RankingDecisionsMeterBinding,
  type RankingDecisionsResult,
} from '@job-scout/core';
import type {
  DirectRankStore,
  SourceRankingCandidate,
} from '@job-scout/firestore';
import type {
  DecisionsCapability,
  DecisionsTransportChoice,
} from './ranking-evaluation-contracts.ts';
import {
  createRateLimitPacer,
  type RateLimitPacer,
} from './rate-limit-pacer.ts';
import {
  loadScreeningRuntimeSettings,
  traceScreeningStep,
  type ScreeningRuntimeSettings,
} from './runtime-settings.ts';

export interface DirectRankingCommand {
  readonly datasetId: string;
  readonly scopeId: string;
  readonly profile: CandidateProfileV1;
  readonly candidates: readonly SourceRankingCandidate[];
  readonly meterBinding: RankingDecisionsMeterBinding;
  readonly modelProfile: DecisionsCapability['profile'];
  readonly dailyRequestLimit: number;
  readonly deadlineMs: number;
  readonly runtimeSettings?: Partial<ScreeningRuntimeSettings>;
}

export type DirectRankingEffects = DecisionsTransportChoice & {
  readonly store: DirectRankStore;
  readonly now: () => number;
  readonly utcNow: () => number;
  readonly signal: AbortSignal;
  readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly loadCredential: () => Promise<string>;
  readonly verifyCapability?: () => Promise<boolean>;
};

export type ModelVerdict = 'apply' | 'maybe' | 'skip';

function deriveModelVerdict(accepted: RankingDecisionsResult): ModelVerdict {
  if (
    accepted.eligibility === 'conflict' ||
    accepted.technical === 'unrelated' ||
    accepted.reason === 'hard_conflict' ||
    accepted.reason === 'outside_scope'
  ) {
    return 'skip';
  }
  if (
    accepted.technical === 'direct' &&
    accepted.eligibility === 'no_conflict' &&
    accepted.reason !== 'experience_gap'
  ) {
    return 'apply';
  }
  return 'maybe';
}

export interface DirectRankingResult {
  readonly locked: boolean;
  readonly ranked: readonly {
    readonly recordId: string;
    readonly priority: number;
    readonly verdict: ModelVerdict;
    readonly reused: boolean;
  }[];
  readonly unranked: readonly {
    readonly recordId: string;
    readonly reason: string;
    readonly nextEligibleAtMs?: number;
  }[];
  readonly unavailable: number;
  readonly interrupted: boolean;
}

const MAX_ATTEMPTS_PER_VACANCY = 3;
const RETRYABLE_HTTP_STATUSES = new Set([500, 502, 503, 504]);

function utcDayKey(utcMs: number): string {
  return new Date(utcMs).toISOString().slice(0, 10);
}

async function acquirePacerGrant(
  pacer: RateLimitPacer,
  estimatedTokens: number,
  effects: Pick<DirectRankingEffects, 'now' | 'utcNow' | 'signal' | 'wait'>,
  cutoff: number,
  maxCooldownWaitMs: number,
  trace: (step: string, extra?: string) => void,
) {
  let waitedCooldownMs = 0;
  for (;;) {
    trace('direct.pacer:start', 'tokens=' + String(estimatedTokens));
    const grant = await pacer.acquire({
      estimatedTokens,
      signal: effects.signal,
    });
    trace(
      'direct.pacer:done',
      'kind=' +
        grant.kind +
        (grant.kind === 'granted'
          ? ' waitedMs=' + String(grant.waitedMs)
          : ' reason=' + grant.reason),
    );
    if (
      grant.kind !== 'deferred' ||
      grant.reason !== 'quota_cooldown' ||
      grant.nextEligibleAtMs === undefined
    ) {
      return grant;
    }
    const delay = Math.max(0, grant.nextEligibleAtMs - effects.utcNow());
    const maxTotalCooldownWaitMs = maxCooldownWaitMs * 4;
    if (
      delay <= 0 ||
      delay > maxCooldownWaitMs ||
      waitedCooldownMs + delay > maxTotalCooldownWaitMs ||
      effects.now() + delay >= cutoff ||
      effects.signal.aborted
    ) {
      return grant;
    }
    waitedCooldownMs += delay;
    await effects.wait(delay, effects.signal);
  }
}

export async function runDirectRanking(
  command: DirectRankingCommand,
  effects: DirectRankingEffects,
): Promise<DirectRankingResult> {
  const settings = loadScreeningRuntimeSettings(
    process.env,
    command.runtimeSettings,
  );
  const trace = (step: string, recordId?: string, extra?: string) => {
    traceScreeningStep(settings.trace, step, recordId, extra);
  };
  const started = effects.now();
  const cutoff =
    Math.min(started + screeningLimits.commandMs, command.deadlineMs) -
    screeningLimits.commandCloseReserveMs;
  const ownerToken = randomUUID();
  const lockTtlMs = Math.max(
    60_000,
    Math.min(
      screeningLimits.ownershipMs,
      Math.max(0, cutoff - started) + 30_000,
    ),
  );
  const acquired = await effects.store.acquireJobLock({
    scopeId: command.scopeId,
    ownerToken,
    nowMs: effects.utcNow(),
    ttlMs: lockTtlMs,
  });
  if (!acquired) {
    return {
      locked: true,
      ranked: [],
      unranked: [],
      unavailable: 0,
      interrupted: false,
    };
  }

  const isAborted = () => effects.signal.aborted || effects.now() >= cutoff;
  const ranked: DirectRankingResult['ranked'][number][] = [];
  const unranked: DirectRankingResult['unranked'][number][] = [];
  let unavailable = 0;
  const runState = { interrupted: false };

  try {
    const dayKey = utcDayKey(effects.utcNow());
    const usage = await effects.store.readDailyUsage({
      scopeId: command.scopeId,
      dayKey,
    });
    const rpdRemaining = Math.max(
      0,
      command.dailyRequestLimit - usage.requests,
    );
    const workerCount = Math.min(
      settings.maxConcurrency,
      Math.max(1, command.candidates.length),
    );
    const pacer = createRateLimitPacer({
      maxConcurrency: workerCount,
      rpm: settings.rpm,
      tpm: settings.tpm,
      rpdRemaining,
      now: effects.utcNow,
      wait: (ms, signal) => effects.wait(ms, signal ?? effects.signal),
    });

    type SlotOutcome =
      | { kind: 'ranked'; value: DirectRankingResult['ranked'][number] }
      | { kind: 'unranked'; value: DirectRankingResult['unranked'][number] }
      | { kind: 'unavailable' };

    async function processOne(
      candidate: SourceRankingCandidate,
    ): Promise<SlotOutcome> {
      const { vacancy, health, authority } = candidate;
      const { recordId } = vacancy.identity;
      const isCurrent = () =>
        !effects.signal.aborted &&
        effects.now() < cutoff &&
        permitsSourceRanking(
          command.datasetId,
          vacancy,
          health,
          authority,
          effects.utcNow(),
        );

      if (
        !permitsSourceRanking(
          command.datasetId,
          vacancy,
          health,
          authority,
          effects.utcNow(),
        )
      ) {
        return { kind: 'unavailable' };
      }
      if (effects.signal.aborted || effects.now() >= cutoff) {
        runState.interrupted = true;
        return {
          kind: 'unranked',
          value: { recordId, reason: 'command_deadline_exceeded' },
        };
      }

      const projection = prepareRankingDecisionsInputV1(command.profile, {
        datasetId: command.datasetId,
        campaignId: sourceRankingCampaign,
        caseId: recordId,
        revision: vacancy.revision,
        observation: sourceRankingObservation(vacancy),
      });
      if (projection.kind !== 'ok') {
        return {
          kind: 'unranked',
          value: { recordId, reason: projection.problem.code },
        };
      }
      const {
        rankingInputText,
        spanMap,
        identity: projected,
      } = projection.value;
      const { projectionVersion: _projectionVersion, ...basis } = projected;
      const identity = {
        ...basis,
        ...rankingDecisionsPins,
        ...command.meterBinding,
      };

      const existing = await effects.store.readRank({
        datasetId: command.datasetId,
        recordId,
      });
      if (
        existing &&
        sourceRankingCompatibility(existing.identity) ===
          sourceRankingCompatibility(identity)
      ) {
        trace('direct.reuse', recordId);
        return {
          kind: 'ranked',
          value: {
            recordId,
            priority: existing.accepted.priority,
            verdict: deriveModelVerdict(existing.accepted),
            reused: true,
          },
        };
      }

      const prepared = prepareRankingDecisionsAttemptV1(
        projection.value,
        command.modelProfile,
        command.meterBinding.providerProjectId,
      );
      if (prepared.kind !== 'ok') {
        return {
          kind: 'unranked',
          value: { recordId, reason: prepared.problem.code },
        };
      }

      const estimatedTokens = Math.max(
        1,
        Math.ceil((vacancy.content.description.text?.length ?? 0) / 4) + 1_000,
      );

      for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_VACANCY; attempt += 1) {
        if (!isCurrent()) {
          runState.interrupted = isAborted();
          return {
            kind: 'unranked',
            value: { recordId, reason: 'command_deadline_exceeded' },
          };
        }
        if (effects.verifyCapability && !(await effects.verifyCapability())) {
          return {
            kind: 'unranked',
            value: { recordId, reason: 'unavailable_ai' },
          };
        }
        const credential = await effects.loadCredential();
        if (!credential) {
          return {
            kind: 'unranked',
            value: { recordId, reason: 'unavailable_ai' },
          };
        }
        const grant = await acquirePacerGrant(
          pacer,
          estimatedTokens,
          effects,
          cutoff,
          settings.maxCooldownWaitMs,
          (step, extra) => {
            trace(step, recordId, extra);
          },
        );
        if (grant.kind !== 'granted') {
          const reason =
            grant.reason === 'rpd_exhausted' ? 'quota_cooldown' : grant.reason;
          return {
            kind: 'unranked',
            value: {
              recordId,
              reason,
              ...(grant.nextEligibleAtMs === undefined
                ? {}
                : { nextEligibleAtMs: grant.nextEligibleAtMs }),
            },
          };
        }

        let response: Awaited<ReturnType<typeof runRankingDecisionsAttemptV1>>;
        try {
          const attemptDeadline = Math.min(
            cutoff,
            effects.now() + settings.attemptTimeoutMs,
          );
          trace('direct.call:start', recordId, 'attempt=' + String(attempt));
          response = await runRankingDecisionsAttemptV1(prepared.value, {
            now: effects.now,
            signal: effects.signal,
            credential,
            attemptId: hashIngestionJson([
              command.datasetId,
              recordId,
              attempt,
              randomUUID(),
            ]),
            ...(effects.liveTransport
              ? { liveTransport: effects.liveTransport }
              : { offlineTransport: effects.offlineTransport }),
            executionDeadlineMs: attemptDeadline,
            cleanupDeadlineMs: Math.min(cutoff, attemptDeadline + 500),
            authorizeAndStart(start) {
              if (!isCurrent()) {
                return Promise.resolve();
              }
              start({
                signal: effects.signal,
                expiresAtMs: attemptDeadline,
                isCurrent,
              });
              return Promise.resolve();
            },
          });
        } finally {
          grant.release();
        }

        const status =
          'status' in response.receipt ? response.receipt.status : undefined;
        trace(
          'direct.call:done',
          recordId,
          'status=' +
            String(status ?? 'none') +
            ' disposition=' +
            response.receipt.disposition,
        );

        if (status === 200 && response.observation?.result) {
          await effects.store.saveRank({
            datasetId: command.datasetId,
            recordId,
            applicability: authority.member,
            identity,
            rankingInputText,
            spanMap,
            request: prepared.value.request,
            accepted: response.observation.result,
            updatedAtMs: effects.utcNow(),
          });
          const tokens =
            response.receipt.metering.kind === 'reliable'
              ? (response.receipt.metering.exact.combinedTokens ??
                estimatedTokens)
              : estimatedTokens;
          await effects.store.recordDailyUsage({
            scopeId: command.scopeId,
            dayKey,
            requests: 1,
            tokens,
            nowMs: effects.utcNow(),
          });
          pacer.recordSuccess();
          return {
            kind: 'ranked',
            value: {
              recordId,
              priority: response.observation.result.priority,
              verdict: deriveModelVerdict(response.observation.result),
              reused: false,
            },
          };
        }

        if (status === 429) {
          const retryAfterMs =
            'retryAfterMs' in response.receipt
              ? response.receipt.retryAfterMs
              : undefined;
          const backoff = pacer.recordRateLimit({
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            refundRpd: true,
          });
          if (
            attempt + 1 < MAX_ATTEMPTS_PER_VACANCY &&
            backoff.backoffMs <= settings.maxCooldownWaitMs &&
            effects.now() + backoff.backoffMs < cutoff &&
            isCurrent()
          ) {
            await effects.wait(backoff.backoffMs, effects.signal);
            continue;
          }
          return {
            kind: 'unranked',
            value: {
              recordId,
              reason: 'quota_cooldown',
              nextEligibleAtMs: backoff.nextEligibleAtMs,
            },
          };
        }

        const retryable =
          (status !== undefined && RETRYABLE_HTTP_STATUSES.has(status)) ||
          response.receipt.disposition === 'timeout' ||
          response.receipt.disposition === 'transport_failure';
        if (
          retryable &&
          attempt + 1 < MAX_ATTEMPTS_PER_VACANCY &&
          isCurrent()
        ) {
          const backoffMs = Math.min(8_000, 1_000 * 2 ** attempt);
          if (effects.now() + backoffMs < cutoff) {
            await effects.wait(backoffMs, effects.signal);
            continue;
          }
        }

        return {
          kind: 'unranked',
          value: {
            recordId,
            reason:
              response.observation?.disposition === 'invalid_response'
                ? 'invalid_response'
                : response.receipt.disposition,
          },
        };
      }

      return {
        kind: 'unranked',
        value: { recordId, reason: 'deferred' },
      };
    }

    let nextIndex = 0;
    const outcomes = new Array<SlotOutcome | undefined>(
      command.candidates.length,
    );

    async function runWorker() {
      while (!runState.interrupted) {
        const index = nextIndex;
        if (index >= command.candidates.length) {
          return;
        }
        nextIndex += 1;
        const candidate = command.candidates[index];
        if (!candidate) {
          continue;
        }
        outcomes[index] = await processOne(candidate);
      }
    }

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    for (const outcome of outcomes) {
      if (!outcome) {
        continue;
      }
      if (outcome.kind === 'ranked') {
        ranked.push(outcome.value);
      } else if (outcome.kind === 'unranked') {
        unranked.push(outcome.value);
      } else {
        unavailable += 1;
      }
    }
  } finally {
    await effects.store.releaseJobLock({
      scopeId: command.scopeId,
      ownerToken,
    });
  }

  return {
    locked: false,
    ranked,
    unranked,
    unavailable,
    interrupted: runState.interrupted,
  };
}
