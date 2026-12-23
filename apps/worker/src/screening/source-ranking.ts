import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prepareRankingDecisionsAttemptV1 } from '@job-scout/agent';
import {
  permitsSourceRanking,
  prepareRankingDecisionsInputV1,
  rankingDecisionsPins,
  rankingDecisionsVersion,
  sourceRankingCampaign,
  sourceRankingCompatibility,
  sourceRankingLimit,
  sourceRankingObservation,
  screeningLimits,
  screeningQuotaIdSchema,
  type CandidateProfileV1,
  type DecisionsProof,
  type ScreeningCharge,
} from '@job-scout/core';
import type {
  DecisionsAuthorize,
  DecisionsReserve,
  ScreeningMutation,
  ScreeningLease,
  ScreeningRepository,
  SourceRankingAccess,
  SourceRankingCandidate,
  SourceRankingRepository,
} from '@job-scout/firestore';
import { executeDecisionsOpportunity } from './ranking-decisions-opportunity.ts';
import {
  createRateLimitPacer,
  type RateLimitPacer,
} from './rate-limit-pacer.ts';
import {
  loadScreeningRuntimeSettings,
  traceScreeningStep,
  type ScreeningRuntimeSettings,
} from './runtime-settings.ts';
import { decisionsCapabilitySchema } from './ranking-evaluation-contracts.ts';
import type {
  DecisionsCapability,
  DecisionsEffects,
  DecisionsTransportChoice,
} from './ranking-evaluation-contracts.ts';

export interface SourceRankingCommand extends SourceRankingAccess {
  readonly datasetId: string;
  readonly logicalCommandId: string;
  readonly profile: CandidateProfileV1;
  readonly collectionDeferred: boolean;
  readonly itemLimit: number;
  readonly commandLimit: ScreeningCharge;
  readonly continuation: string | null;
  readonly cleanupContinuation?: string | null;
  readonly authorityCleanupContinuation?: string | null;
  readonly existingRankIds?: ReadonlySet<string>;
  readonly maxConcurrency?: number;
  readonly runtimeSettings?: Partial<ScreeningRuntimeSettings>;
}

export type SourceRankingEffects = Pick<
  DecisionsEffects,
  'now' | 'utcNow' | 'signal' | 'loadCredential' | 'wait'
> &
  DecisionsTransportChoice & {
    readonly source: Omit<SourceRankingRepository, 'recordFixtureAuthority'>;
    readonly screening: Pick<
      ScreeningRepository,
      | 'acquire'
      | 'close'
      | 'readAllowance'
      | 'registerWork'
      | 'readCase'
      | 'confirmDispatch'
      | 'settleAttempt'
    > & {
      claimAndReserve(
        input: DecisionsReserve,
      ): Promise<ScreeningMutation<DecisionsProof>>;
      markDispatchAuthorized(
        input: DecisionsAuthorize,
      ): Promise<ScreeningMutation<DecisionsProof>>;
    };
    readonly capability: Omit<DecisionsCapability, 'role' | 'mode'> &
      (
        | { readonly role: 'fixtures'; readonly mode: 'controlled_offline' }
        | {
            readonly role: 'owner_first_test';
            readonly mode: 'owner_activated';
          }
      );
    readonly verifyCapability?: () => Promise<boolean>;
    readonly hasDispatchBudget?: () => boolean;
  };

export interface SourceRankingResult {
  readonly ranked: readonly {
    readonly recordId: string;
    readonly priority: number;
    readonly reused: boolean;
  }[];
  readonly unranked: readonly {
    readonly recordId: string;
    readonly reason: string;
    readonly nextEligibleAtMs?: number;
  }[];
  readonly unavailable: number;
  readonly omitted: boolean;
  readonly continuation: string | null;
  readonly remaining: SourceRankingAccess['remaining'];
  readonly closeUnconfirmed?: true;
  readonly maintenance?: Awaited<
    ReturnType<SourceRankingRepository['cleanDerivatives']>
  >;
}

const sourceCapability = z.union([
  decisionsCapabilitySchema.extend({ role: z.literal('fixtures') }),
  decisionsCapabilitySchema.extend({
    role: z.literal('owner_first_test'),
    mode: z.literal('owner_activated'),
  }),
]);

function commandStorage(input: SourceRankingAccess['remaining']) {
  const remaining = {
    reads: input.reads,
    writes: input.writes,
    deletes: input.deletes,
  };
  return {
    remaining,
    take(cost: SourceRankingAccess['remaining']) {
      if (
        remaining.reads < cost.reads ||
        remaining.writes < cost.writes ||
        remaining.deletes < cost.deletes
      ) {
        return false;
      }
      remaining.reads -= cost.reads;
      remaining.writes -= cost.writes;
      remaining.deletes -= cost.deletes;
      return true;
    },
  };
}

async function rankCandidate(
  candidate: SourceRankingCandidate,
  command: SourceRankingCommand,
  effects: SourceRankingEffects,
  lease: ScreeningLease | null,
  cutoff: number,
  budget: ReturnType<typeof commandStorage>,
  pacer: RateLimitPacer | null,
  settings: ScreeningRuntimeSettings,
) {
  const traceStep = (step: string, id?: string, extra?: string) => {
    traceScreeningStep(settings.trace, step, id, extra);
  };
  const { vacancy, health, authority } = candidate;
  const { recordId } = vacancy.identity;
  const current = () =>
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
    return { kind: 'unavailable' } as const;
  }
  if (!current()) {
    return { kind: 'omitted' } as const;
  }
  const unranked = (reason: string, nextEligibleAtMs?: number) => ({
    kind: 'unranked' as const,
    recordId,
    reason,
    ...(nextEligibleAtMs === undefined ? {} : { nextEligibleAtMs }),
  });
  const projection = prepareRankingDecisionsInputV1(command.profile, {
    datasetId: command.datasetId,
    campaignId: sourceRankingCampaign,
    caseId: recordId,
    revision: vacancy.revision,
    observation: sourceRankingObservation(vacancy),
  });
  if (projection.kind !== 'ok') {
    return unranked(projection.problem.code);
  }
  const { capability, screening, source } = effects;
  const { rankingInputText, spanMap, identity: projected } = projection.value;
  const { projectionVersion: _projectionVersion, ...basis } = projected;
  const identity = {
    ...basis,
    ...rankingDecisionsPins,
    ...capability.meterBinding,
  };
  const readRank = () =>
    source.readCurrentRank({
      member: authority.member,
      deadlineMs: cutoff,
      remaining: { reads: 11, writes: 0, deletes: 0 },
    });
  if (!lease || effects.hasDispatchBudget?.() === false) {
    if (command.existingRankIds && !command.existingRankIds.has(recordId)) {
      return unranked('ownership_unavailable');
    }
    if (!budget.take({ reads: 11, writes: 0, deletes: 0 })) {
      return { kind: 'omitted' } as const;
    }
    const rank = await readRank();
    if (
      rank?.generating.accepted &&
      current() &&
      sourceRankingCompatibility(rank.generating.identity) ===
        sourceRankingCompatibility(identity)
    ) {
      return {
        kind: 'ranked',
        recordId,
        reused: true,
        priority: rank.generating.accepted.priority,
      } as const;
    }
    return unranked('ownership_unavailable');
  }
  if (!budget.take({ reads: 43, writes: 6, deletes: 0 })) {
    return { kind: 'omitted' } as const;
  }
  traceStep('registerWork:start', recordId);
  const registered = await screening.registerWork({
    schemaVersion: rankingDecisionsVersion,
    identity,
    rankingInputText,
    spanMap,
    source: authority,
    operationId: randomUUID(),
    lease,
  });
  traceStep(
    'registerWork:done',
    recordId,
    'kind=' +
      registered.kind +
      (registered.kind === 'refused' ? ' reason=' + registered.reason : ''),
  );
  if (registered.kind !== 'confirmed') {
    return unranked(
      registered.kind === 'uncertain'
        ? 'ambiguous_write'
        : 'registration_deferred',
    );
  }
  const original = await readRank();
  if (
    original?.generating.accepted &&
    current() &&
    sourceRankingCompatibility(original.generating.identity) ===
      sourceRankingCompatibility(identity)
  ) {
    return {
      kind: 'ranked',
      recordId,
      reused: true,
      priority: original.generating.accepted.priority,
    } as const;
  }
  const prepared = prepareRankingDecisionsAttemptV1(
    projection.value,
    capability.profile,
    capability.meterBinding.providerProjectId,
  );
  if (prepared.kind !== 'ok') {
    return unranked(prepared.problem.code);
  }
  const lookup = {
    schemaVersion: rankingDecisionsVersion,
    identity,
    source: authority,
    forLogicalCommand: lease.logicalCommandId,
  } as const;
  traceStep('readCase:start', recordId);
  let row = await screening.readCase(lookup);
  traceStep('readCase:done', recordId, 'found=' + String(row !== null));
  let workUnavailableCount = 0;
  for (let attempt = 0; row && current() && attempt < 2; attempt += 1) {
    if (
      sourceRankingCompatibility(row.identity) !==
      sourceRankingCompatibility(identity)
    ) {
      return unranked('incompatible_analysis');
    }
    if (!budget.take({ reads: 134, writes: 44, deletes: 0 })) {
      return { kind: 'omitted' } as const;
    }
    let grant: Awaited<ReturnType<RateLimitPacer['acquire']>> | null = null;
    if (pacer) {
      const estimatedTokens = Math.max(
        1,
        Math.ceil((vacancy.content.description.text?.length ?? 0) / 4) + 1_000,
      );
      let waitedCooldownMs = 0;
      for (;;) {
        traceStep(
          'pacer.acquire:start',
          recordId,
          'tokens=' + String(estimatedTokens),
        );
        grant = await pacer.acquire({
          estimatedTokens,
          signal: effects.signal,
        });
        traceStep(
          'pacer.acquire:done',
          recordId,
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
          break;
        }
        const delay = Math.max(0, grant.nextEligibleAtMs - effects.utcNow());
        if (
          delay <= 0 ||
          waitedCooldownMs + delay > settings.maxCooldownWaitMs ||
          effects.now() + delay >= cutoff ||
          !current()
        ) {
          break;
        }
        waitedCooldownMs += delay;
        await effects.wait(delay, effects.signal);
      }
      if (grant.kind !== 'granted') {
        const reason =
          grant.reason === 'rpd_exhausted' ? 'quota_cooldown' : grant.reason;
        return unranked(reason, grant.nextEligibleAtMs);
      }
    }
    traceStep('execute:start', recordId, 'attempt=' + String(attempt));
    let outcome: Awaited<ReturnType<typeof executeDecisionsOpportunity>>;
    try {
      outcome = await executeDecisionsOpportunity(
        row.identity,
        prepared.value,
        row,
        capability,
        screening,
        lease,
        effects,
        {
          cutoff,
          current,
          async verify() {
            return (
              current() &&
              (effects.verifyCapability === undefined ||
                (await effects.verifyCapability())) &&
              current()
            );
          },
        },
        authority,
        {
          attemptTimeoutMs: settings.attemptTimeoutMs,
          trace: settings.trace,
        },
      );
    } finally {
      if (grant?.kind === 'granted') {
        grant.release();
      }
    }
    if ('reason' in outcome) {
      traceStep(
        'execute:done',
        recordId,
        'reason=' +
          outcome.reason +
          (outcome.refusalReason
            ? ' refusalReason=' + outcome.refusalReason
            : ''),
      );
      if (
        outcome.reason === 'deferred' &&
        outcome.refusalReason === 'work_unavailable' &&
        workUnavailableCount < settings.workUnavailableRetries &&
        current()
      ) {
        const backoffMs = Math.min(4_000, 500 * 2 ** workUnavailableCount);
        workUnavailableCount += 1;
        const waitMs = Math.min(backoffMs, Math.max(0, cutoff - effects.now()));
        if (waitMs > 0) {
          await effects.wait(waitMs, effects.signal);
        }
        attempt -= 1;
        continue;
      }
      return unranked(
        outcome.reason,
        outcome.nextEligibleAtMs ?? row.nextEligibleAtMs ?? undefined,
      );
    }
    traceStep(
      'execute:done',
      recordId,
      'status=' +
        String(
          'status' in outcome.response.receipt
            ? outcome.response.receipt.status
            : 'none',
        ),
    );
    const updated = await readRank();
    if (
      updated?.generating.accepted &&
      current() &&
      sourceRankingCompatibility(updated.generating.identity) ===
        sourceRankingCompatibility(identity)
    ) {
      return {
        kind: 'ranked',
        recordId,
        reused: false,
        priority: updated.generating.accepted.priority,
      } as const;
    }
    row = await screening.readCase(lookup);
    const receiptStatus =
      'status' in outcome.response.receipt
        ? outcome.response.receipt.status
        : undefined;
    if (receiptStatus === 429) {
      const retryAfterMs =
        'retryAfterMs' in outcome.response.receipt
          ? outcome.response.receipt.retryAfterMs
          : undefined;
      const backoff = pacer?.recordRateLimit(
        retryAfterMs === undefined ? undefined : { retryAfterMs },
      );
      if (
        backoff &&
        backoff.backoffMs > 0 &&
        backoff.backoffMs <= settings.maxCooldownWaitMs &&
        effects.now() + backoff.backoffMs < cutoff
      ) {
        await effects.wait(backoff.backoffMs, effects.signal);
      }
      return unranked(
        'quota_cooldown',
        row?.nextEligibleAtMs ?? backoff?.nextEligibleAtMs,
      );
    }
    if (receiptStatus === 200) {
      pacer?.recordSuccess();
    }
  }
  return unranked('deferred', row?.nextEligibleAtMs ?? undefined);
}

export async function runSourceRanking(
  command: SourceRankingCommand,
  effects: SourceRankingEffects,
): Promise<SourceRankingResult> {
  const settings = loadScreeningRuntimeSettings(
    process.env,
    command.runtimeSettings,
  );
  const traceStep = (step: string, id?: string, extra?: string) => {
    traceScreeningStep(settings.trace, step, id, extra);
  };
  const ranked: SourceRankingResult['ranked'][number][] = [];
  const unranked: SourceRankingResult['unranked'][number][] = [];
  let unavailable = 0;
  let continuation = command.continuation;
  const started = effects.now();
  const cutoff =
    Math.min(started + screeningLimits.commandMs, command.deadlineMs) -
    screeningLimits.commandCloseReserveMs;
  const available = () => !effects.signal.aborted && effects.now() < cutoff;
  const budget = commandStorage(command.remaining);
  let maintenance: SourceRankingResult['maintenance'];
  let closeUnconfirmed = false;
  const report = (omitted: boolean): SourceRankingResult => ({
    ranked,
    unranked,
    unavailable,
    omitted,
    continuation,
    remaining: { ...budget.remaining },
    ...(maintenance ? { maintenance } : {}),
    ...(closeUnconfirmed ? { closeUnconfirmed: true } : {}),
  });
  const capability = sourceCapability.safeParse(effects.capability);
  if (
    !available() ||
    !Number.isFinite(cutoff) ||
    !Number.isSafeInteger(command.itemLimit) ||
    command.itemLimit < 1 ||
    !Object.values(command.remaining).every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) ||
    !screeningQuotaIdSchema.safeParse(command.logicalCommandId).success ||
    !capability.success ||
    (capability.data.role === 'owner_first_test' &&
      (!effects.liveTransport || !effects.verifyCapability)) ||
    (capability.data.role === 'fixtures' && !effects.offlineTransport) ||
    capability.data.datasetId !== command.datasetId
  ) {
    return report(true);
  }
  const cleanupRemaining = { reads: 166, writes: 2, deletes: 72 };
  if (
    budget.remaining.reads >= cleanupRemaining.reads + 5 &&
    budget.take(cleanupRemaining)
  ) {
    maintenance = await effects.source.cleanDerivatives({
      deadlineMs: cutoff,
      remaining: cleanupRemaining,
      limit: 1,
      continuation: command.cleanupContinuation ?? null,
      authorityContinuation: command.authorityCleanupContinuation ?? null,
    });
  }
  const limit = Math.min(
    sourceRankingLimit,
    command.itemLimit,
    Math.floor((budget.remaining.reads - 3) / 2),
  );
  if (
    limit < 1 ||
    !budget.take({ reads: 3 + limit * 2, writes: 0, deletes: 0 })
  ) {
    return report(true);
  }
  traceStep('listCandidates:start', undefined, 'limit=' + String(limit));
  let page: Awaited<ReturnType<SourceRankingRepository['listCandidates']>>;
  try {
    page = await effects.source.listCandidates({
      ...command,
      remaining: { reads: 3 + limit * 2, writes: 0, deletes: 0 },
      deadlineMs: cutoff,
      limit,
    });
    traceStep(
      'listCandidates:done',
      undefined,
      'count=' + String(page.candidates.length),
    );
  } catch {
    traceStep('listCandidates:error');
    return report(true);
  }
  let lease: ScreeningLease | null = null;
  const utc = effects.utcNow();
  if (
    (page.candidates.length > 0 || maintenance?.kind === 'incomplete') &&
    available() &&
    utc >= capability.data.validFromMs &&
    utc < capability.data.expiresAtMs &&
    budget.take({ reads: 128, writes: 35, deletes: 0 })
  ) {
    traceStep('acquire:start');
    const ownership = await effects.screening.acquire({
      logicalCommandId: command.logicalCommandId,
      commandLimit: command.commandLimit,
      operationId: randomUUID(),
      ownerToken: randomUUID(),
    });
    traceStep('acquire:done', undefined, 'kind=' + ownership.kind);
    if (ownership.kind === 'confirmed') {
      lease = ownership.value;
    }
  }
  const workCutoff = Math.min(
    cutoff,
    (lease?.commandDeadlineMs ?? Infinity) -
      screeningLimits.commandCloseReserveMs,
  );
  const state = { interrupted: false };
  const requestedConcurrency =
    command.maxConcurrency ?? settings.maxConcurrency;
  const allowConcurrency =
    command.maxConcurrency !== undefined
      ? command.maxConcurrency > 1
      : !command.existingRankIds && settings.maxConcurrency > 1;
  const workerCount =
    lease && allowConcurrency
      ? Math.min(
          screeningLimits.maxConcurrency,
          Math.max(1, Math.floor(requestedConcurrency)),
          command.commandLimit.requests,
          page.candidates.length,
        )
      : 1;
  let pacer: RateLimitPacer | null = null;
  if (lease && page.candidates.length > 0) {
    pacer = createRateLimitPacer({
      maxConcurrency: Math.max(1, workerCount),
      rpm: settings.rpm,
      tpm: settings.tpm,
      rpdRemaining: Math.max(
        page.candidates.length * 2,
        command.commandLimit.requests,
      ),
      now: effects.utcNow,
      wait: (ms, signal) => effects.wait(ms, signal ?? effects.signal),
    });
  }

  type SlotOutcome =
    | { kind: 'ranked'; value: SourceRankingResult['ranked'][number] }
    | { kind: 'unranked'; value: SourceRankingResult['unranked'][number] }
    | { kind: 'unavailable' }
    | { kind: 'omitted' };

  async function processCandidate(
    candidate: SourceRankingCandidate,
  ): Promise<SlotOutcome> {
    const recordId = candidate.vacancy.identity.recordId;
    if (effects.signal.aborted || effects.now() >= workCutoff) {
      state.interrupted = true;
      return {
        kind: 'unranked',
        value: { recordId, reason: 'command_deadline_exceeded' },
      };
    }

    const result = await rankCandidate(
      candidate,
      command,
      effects,
      lease,
      workCutoff,
      budget,
      pacer,
      settings,
    );

    if (result.kind === 'omitted') {
      state.interrupted = true;
      return { kind: 'omitted' };
    }
    const readAuthority = effects.source.readCurrentAuthority;
    const deferredForReport =
      command.existingRankIds &&
      result.kind === 'unranked' &&
      result.reason === 'ownership_unavailable';
    const needsRecheck =
      result.kind === 'unavailable' || deferredForReport
        ? null
        : candidate.authority;
    if (needsRecheck && !budget.take({ reads: 5, writes: 0, deletes: 0 })) {
      state.interrupted = true;
      return { kind: 'omitted' };
    }
    let displayable = !needsRecheck;
    if (needsRecheck && typeof readAuthority === 'function') {
      try {
        displayable = await readAuthority({
          member: needsRecheck.member,
          deadlineMs: cutoff,
          remaining: { reads: 5, writes: 0, deletes: 0 },
        });
      } catch {
        displayable = false;
      }
    }
    if (result.kind === 'unranked' && result.reason === 'ambiguous_write') {
      state.interrupted = true;
    }
    if (!displayable) {
      return { kind: 'unavailable' };
    }
    if (result.kind === 'ranked') {
      const { kind: _kind, ...rank } = result;
      return { kind: 'ranked', value: rank };
    }
    if (result.kind === 'unranked') {
      const { kind: _kind, ...entry } = result;
      return { kind: 'unranked', value: entry };
    }
    return { kind: 'unavailable' };
  }

  try {
    let nextIndex = 0;
    const completed = new Array<boolean>(page.candidates.length).fill(false);
    const outcomes = new Array<SlotOutcome | undefined>(page.candidates.length);

    async function runWorker() {
      while (!state.interrupted) {
        const currentIndex = nextIndex;
        if (currentIndex >= page.candidates.length) {
          return;
        }
        nextIndex += 1;
        const candidate = page.candidates[currentIndex];
        if (!candidate) {
          continue;
        }
        outcomes[currentIndex] = await processCandidate(candidate);
        completed[currentIndex] = true;
      }
    }

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.max(1, workerCount); i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    for (const outcome of outcomes) {
      if (!outcome || outcome.kind === 'omitted') {
        continue;
      }
      if (outcome.kind === 'ranked') {
        ranked.push(outcome.value);
      } else if (outcome.kind === 'unranked') {
        unranked.push(outcome.value);
      } else {
        unavailable++;
      }
    }

    if (state.interrupted) {
      for (let i = 0; i < completed.length; i += 1) {
        if (!completed[i]) {
          break;
        }
        const candidate = page.candidates[i];
        if (candidate) {
          continuation = candidate.vacancy.identity.recordId;
        }
      }
    }
  } finally {
    if (lease) {
      traceStep('close:start');
      const closed = await effects.screening.close({
        lease,
        operationId: randomUUID(),
      });
      traceStep('close:done', undefined, 'kind=' + closed.kind);
      closeUnconfirmed = closed.kind !== 'confirmed';
    }
  }
  if (!state.interrupted) {
    continuation = page.continuation;
  }
  return report(
    state.interrupted ||
      closeUnconfirmed ||
      page.omitted === true ||
      page.continuation !== null,
  );
}
