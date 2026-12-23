import type { SourceRankingCandidate } from '@job-scout/firestore';
import {
  prepareRankingDecisionsInputV1,
  rankingDecisionsPins,
  sourceRankingCampaign,
  sourceRankingObservation,
} from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { decisionsCapabilitySchema } from './ranking-evaluation-contracts.ts';
import {
  runSourceRanking,
  type SourceRankingCommand,
  type SourceRankingEffects,
} from './source-ranking.ts';
import {
  campaign,
  datasetId,
  example,
  limit,
} from './test-fixtures/ranking-decisions/campaign.ts';
import {
  applied,
  clearHealth,
  epoch,
  hour,
  unchecked,
} from './test-fixtures/source-ranking/records.ts';

function candidate(externalId: string): SourceRankingCandidate {
  const vacancy = unchecked(externalId);
  return { vacancy, health: clearHealth, authority: applied(vacancy) };
}

function fixture(candidates: SourceRankingCandidate[]) {
  const ordered = candidates.toSorted((a, b) =>
    a.vacancy.identity.recordId.localeCompare(b.vacancy.identity.recordId),
  );
  const clock = { elapsedMs: 0, utcMs: epoch };
  const reserve = vi.fn().mockResolvedValue({ kind: 'refused' });
  const start = vi.fn(() => {
    throw new Error('The closed allowance cannot start a request');
  });
  const listCandidates: SourceRankingEffects['source']['listCandidates'] = ({
    limit: pageSize,
    continuation,
  }) => {
    const after = ordered.findIndex(
      ({ vacancy }) => vacancy.identity.recordId === continuation,
    );
    const page = ordered.slice(after + 1, after + 1 + pageSize);
    return Promise.resolve({
      candidates: page,
      continuation:
        after + 1 + page.length < ordered.length
          ? (page.at(-1)?.vacancy.identity.recordId ?? continuation)
          : null,
    });
  };
  const effects: SourceRankingEffects = {
    now: () => clock.elapsedMs,
    utcNow: () => clock.utcMs,
    signal: new AbortController().signal,
    source: {
      listCandidates,
      readCurrentAuthority: vi.fn().mockResolvedValue(true),
      readCurrentRank: vi.fn().mockResolvedValue(null),
      cleanDerivatives: vi.fn().mockResolvedValue({
        kind: 'verified',
        continuation: null,
      }),
    },
    screening: {
      acquire: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: {
          token: 'source-unit-owner',
          generation: 1,
          logicalCommandId: 'source-unit-command',
          expiresAtMs: 480_000,
          commandDeadlineMs: 420_000,
        },
      }),
      close: vi.fn().mockResolvedValue({ kind: 'confirmed' }),
      readAllowance: vi.fn().mockResolvedValue(null),
      readCase: vi.fn().mockResolvedValue(null),
      registerWork: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: { transition: 'registered', workKey: 'a'.repeat(64) },
      }),
      claimAndReserve: reserve,
      markDispatchAuthorized: vi.fn(),
      confirmDispatch: vi.fn(),
      settleAttempt: vi.fn(),
    },
    capability: {
      ...decisionsCapabilitySchema.parse(campaign('source-unit').capability),
      role: 'fixtures',
      validFromMs: epoch - 1,
      expiresAtMs: epoch + 48 * hour,
    },
    loadCredential: start,
    offlineTransport: { port: 1, ca: '', resolve: start, observeStart: start },
    wait: start,
  };
  function run(patch: Partial<SourceRankingCommand> = {}) {
    return runSourceRanking(
      {
        datasetId,
        profile: example.profile,
        logicalCommandId: 'source-unit-command',
        collectionDeferred: true,
        itemLimit: ordered.length,
        commandLimit: limit,
        deadlineMs: 420_000,
        remaining: { reads: 100, writes: 100, deletes: 10 },
        continuation: null,
        ...patch,
      },
      effects,
    );
  }
  return { ordered, clock, reserve, start, run, effects };
}

it('withholds display when current authority is lost', async () => {
  const env = fixture([candidate('71')]);
  vi.mocked(env.effects.source.readCurrentAuthority).mockResolvedValue(false);
  const result = await env.run();
  expect(result).toMatchObject({ ranked: [], unranked: [], unavailable: 1 });
});

it('charges initial opportunity before reading allowance', async () => {
  const member = candidate('72');
  const env = fixture([member]);
  const input = prepareRankingDecisionsInputV1(example.profile, {
    datasetId,
    campaignId: sourceRankingCampaign,
    caseId: member.vacancy.identity.recordId,
    revision: member.vacancy.revision,
    observation: sourceRankingObservation(member.vacancy),
  });
  if (input.kind !== 'ok') {
    throw new Error('Expected source projection');
  }
  env.effects.screening.readCase = vi.fn().mockResolvedValue({
    identity: {
      ...input.value.identity,
      ...rankingDecisionsPins,
      ...env.effects.capability.meterBinding,
    },
    eligibleAtMs: null,
    nextEligibleAtMs: null,
  });
  const result = await env.run({
    remaining: { reads: 180, writes: 41, deletes: 0 },
  });
  expect(result.omitted).toBe(true);
  expect(env.effects.screening.readAllowance).not.toHaveBeenCalled();
});

it('withholds a previous profile rank after registration', async () => {
  const member = candidate('73');
  const env = fixture([member]);
  const input = prepareRankingDecisionsInputV1(example.profile, {
    datasetId,
    campaignId: sourceRankingCampaign,
    caseId: member.vacancy.identity.recordId,
    revision: member.vacancy.revision,
    observation: sourceRankingObservation(member.vacancy),
  });
  if (input.kind !== 'ok') {
    throw new Error('Expected source projection');
  }
  const identity = {
    ...input.value.identity,
    ...rankingDecisionsPins,
    ...env.effects.capability.meterBinding,
  };
  env.effects.source.readCurrentRank = vi.fn().mockResolvedValue({
    generating: { identity, accepted: { priority: 75 } },
  });
  const result = await env.run({
    profile: { ...example.profile, profileRevision: 'different-profile' },
    remaining: { reads: 500, writes: 100, deletes: 0 },
  });
  expect(result.ranked).toEqual([]);
  expect(result.unranked).toHaveLength(1);
});

it('backs off gracefully on transient work_unavailable before deferring', async () => {
  const member = candidate('74');
  const env = fixture([member]);
  const input = prepareRankingDecisionsInputV1(example.profile, {
    datasetId,
    campaignId: sourceRankingCampaign,
    caseId: member.vacancy.identity.recordId,
    revision: member.vacancy.revision,
    observation: sourceRankingObservation(member.vacancy),
  });
  if (input.kind !== 'ok') {
    throw new Error('Expected source projection');
  }
  const { projectionVersion: _projectionVersion, ...basis } =
    input.value.identity;
  const identity = {
    ...basis,
    ...rankingDecisionsPins,
    ...env.effects.capability.meterBinding,
  };
  env.effects.screening.readCase = vi.fn().mockResolvedValue({
    identity,
    eligibleAtMs: epoch,
    nextEligibleAtMs: null,
  });
  env.effects.screening.readAllowance = vi.fn().mockResolvedValue({
    scopeId: env.effects.capability.scopeId,
    generation: env.effects.capability.ledgerGeneration,
    nextEligibleAtMs: epoch,
    meters: [
      {
        id: 'rpd-requests',
        unit: 'requests',
        remaining: 10,
        startsAtMs: epoch - hour,
        endsAtMs: epoch + 24 * hour,
      },
    ],
  });
  env.reserve.mockResolvedValue({
    kind: 'refused',
    reason: 'work_unavailable',
  });
  const waits: number[] = [];
  const result = await runSourceRanking(
    {
      datasetId,
      profile: example.profile,
      logicalCommandId: 'source-unit-command',
      collectionDeferred: true,
      itemLimit: env.ordered.length,
      commandLimit: limit,
      deadlineMs: 420_000,
      remaining: { reads: 2_000, writes: 500, deletes: 0 },
      continuation: null,
      runtimeSettings: { workUnavailableRetries: 3 },
    },
    {
      ...env.effects,
      wait: (ms: number) => {
        waits.push(ms);
        env.clock.elapsedMs += ms;
        env.clock.utcMs += ms;
        return Promise.resolve();
      },
    },
  );

  expect(env.reserve).toHaveBeenCalledTimes(4);
  expect(waits).toEqual([500, 1_000, 2_000]);
  expect(result.unranked).toEqual([
    { recordId: member.vacancy.identity.recordId, reason: 'deferred' },
  ]);
});
