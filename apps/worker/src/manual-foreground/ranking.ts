import {
  hashIngestionJson,
  rankingDecisionsInputLimit,
  rankingDecisionsVersion,
  sourceRankingCampaign,
  type CandidateProfileV1,
  type RankingDecisionsMeterBinding,
  type ScreeningAllowance,
} from '@job-scout/core';
import type { SourceRankingAccess } from '@job-scout/firestore';
import {
  runSourceRanking,
  type SourceRankingEffects,
  type SourceRankingResult,
} from '../screening/source-ranking.ts';

export async function rankForeground(
  input: {
    datasetId: string;
    profile: CandidateProfileV1;
    records: number;
    requests: number;
    collectionDeferred: boolean;
    workEnd: number;
    allowance: ScreeningAllowance;
    meterBinding: RankingDecisionsMeterBinding;
    validFromMs: number;
    expiresAtMs: number;
    remaining: SourceRankingAccess['remaining'];
    prepareCommand: () => Promise<{
      logicalCommandId: string;
      requests: number;
    } | null>;
    existingRankIds: ReadonlySet<string>;
    maxConcurrency?: number;
  },
  effects: Omit<
    SourceRankingEffects,
    'capability' | 'offlineTransport' | 'liveTransport'
  > & {
    offlineTransport?: SourceRankingEffects['offlineTransport'];
    liveTransport?: SourceRankingEffects['liveTransport'];
  },
) {
  const { allowance, meterBinding, workEnd } = input;
  const { now, utcNow, signal, screening, wait } = effects;
  const interrupted = () => signal.aborted;
  const {
    offlineTransport: fixtureTransport,
    liveTransport: ownerTransport,
    ...commonEffects
  } = effects;
  const ranked = new Map<string, SourceRankingResult['ranked'][number]>();
  const commands: string[] = [];
  let remaining = input.remaining;
  let debited = 0;
  const expiresAtMs = Math.min(
    input.expiresAtMs,
    ...allowance.meters.map(({ endsAtMs }) => endsAtMs),
  );
  const capability: Omit<SourceRankingEffects['capability'], 'role' | 'mode'> =
    {
      schemaVersion: rankingDecisionsVersion,
      freeOnly: true as const,
      datasetId: input.datasetId,
      campaignId: sourceRankingCampaign,
      campaignDigest: hashIngestionJson([
        input.datasetId,
        sourceRankingCampaign,
      ]),
      scopeId: allowance.scopeId,
      ledgerGeneration: allowance.generation,
      validFromMs: Math.max(
        input.validFromMs,
        ...allowance.meters.map(({ startsAtMs }) => startsAtMs),
      ),
      expiresAtMs,
      profile: {
        model: meterBinding.model,
        maxInputTokens: rankingDecisionsInputLimit,
        maxCompletionTokens: 0 as const,
      },
      meterBinding,
    };
  const publicResult = (closeUnconfirmed: boolean) => ({
    ranked: [...ranked.values()],
    commands,
    remaining,
    closeUnconfirmed,
  });
  const boundScreening: SourceRankingEffects['screening'] = {
    ...screening,
    async claimAndReserve(request) {
      if (debited >= input.requests) {
        return { kind: 'refused', reason: 'quota_exhausted' };
      }
      const reserved = await screening.claimAndReserve(request);
      if (reserved.kind !== 'refused') {
        debited++;
      }
      return reserved;
    },
  };
  const transport = ownerTransport
    ? {
        liveTransport: ownerTransport,
        capability: {
          ...capability,
          role: 'owner_first_test' as const,
          mode: 'owner_activated' as const,
        },
      }
    : fixtureTransport && {
        offlineTransport: fixtureTransport,
        capability: {
          ...capability,
          role: 'fixtures' as const,
          mode: 'controlled_offline' as const,
        },
      };
  if (!transport) {
    return publicResult(false);
  }
  for (let index = 0; index <= input.requests && !interrupted(); index++) {
    const deadlineMs = Math.min(
      workEnd,
      now() + Math.max(0, expiresAtMs - utcNow()),
    );
    if (now() + 5_000 >= deadlineMs) {
      break;
    }
    const admission = await input.prepareCommand();
    if (!admission) {
      break;
    }
    const { logicalCommandId, requests } = admission;
    commands.push(logicalCommandId);
    const commandResult = await runSourceRanking(
      {
        datasetId: input.datasetId,
        logicalCommandId,
        profile: input.profile,
        collectionDeferred: input.collectionDeferred,
        itemLimit: input.records,
        commandLimit: {
          requests,
          inputTokens: requests * rankingDecisionsInputLimit,
          completionTokens: 0,
          combinedTokens: requests * rankingDecisionsInputLimit,
        },
        continuation: null,
        deadlineMs,
        remaining,
        existingRankIds: input.existingRankIds,
        ...(input.maxConcurrency === undefined
          ? {}
          : { maxConcurrency: input.maxConcurrency }),
      },
      {
        ...commonEffects,
        ...transport,
        screening: boundScreening,
        hasDispatchBudget: () => debited < input.requests,
      },
    );
    for (const result of commandResult.ranked) {
      if (!ranked.has(result.recordId)) {
        ranked.set(result.recordId, result);
      }
    }
    remaining = commandResult.remaining;
    if (commandResult.closeUnconfirmed) {
      return publicResult(true);
    }
    if (interrupted() || debited >= input.requests || utcNow() >= expiresAtMs) {
      break;
    }
    const eligible = Math.min(
      ...commandResult.unranked.flatMap(({ nextEligibleAtMs }) =>
        nextEligibleAtMs !== undefined && nextEligibleAtMs > utcNow()
          ? [nextEligibleAtMs]
          : [],
      ),
    );
    const delay = eligible - utcNow();
    if (
      !Number.isFinite(delay) ||
      eligible + 5_000 >= expiresAtMs ||
      now() + delay + 5_000 >= workEnd
    ) {
      break;
    }
    await wait(delay, signal);
  }
  return publicResult(false);
}
