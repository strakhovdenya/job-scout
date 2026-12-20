import type { SourceRankingCandidate } from '@job-scout/firestore';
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
  instant,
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
  return { ordered, clock, reserve, start, run };
}

it('continues bounded retained work without losing eligible vacancies', async () => {
  const env = fixture(['17', '18', '19'].map(candidate));
  const ids = env.ordered.map(({ vacancy }) => vacancy.identity.recordId);
  const first = await env.run({ itemLimit: 2 });
  expect(first).toMatchObject({ ranked: [], unavailable: 0, omitted: true });
  expect(first.unranked.map(({ recordId }) => recordId)).toEqual(
    ids.slice(0, 2),
  );
  expect(first.continuation).toEqual(expect.any(String));

  const blocked = await env.run({
    continuation: first.continuation,
    remaining: { reads: 0, writes: 0, deletes: 0 },
  });
  expect(blocked).toMatchObject({ ranked: [], unranked: [], omitted: true });
  expect(blocked.continuation).toEqual(expect.any(String));
  env.clock.elapsedMs = 415_000;
  const timed = await env.run({ continuation: blocked.continuation });
  expect(timed).toMatchObject({ ranked: [], unranked: [], omitted: true });
  expect(timed.continuation).toEqual(expect.any(String));
  env.clock.elapsedMs = 0;
  const last = await env.run({ continuation: timed.continuation });
  expect(last).toMatchObject({
    ranked: [],
    unranked: [{ recordId: ids[2] }],
    unavailable: 0,
    omitted: false,
    continuation: null,
  });
  expect(last.unranked[0]?.reason).toMatch(/.+/u);
  expect(env.reserve).toHaveBeenCalledTimes(0);
});

it('gates retained work on applied fresh authority', async () => {
  const fresh = candidate('31');
  const uncheckedRow = candidate('32');
  const pending = candidate('33');
  const held = candidate('34');
  const future = candidate('35');
  const contradictory = candidate('36');
  const unavailable = candidate('37');
  const env = fixture([
    fresh,
    { ...uncheckedRow, authority: null },
    {
      ...pending,
      authority: { ...applied(pending.vacancy), state: 'pending' },
    },
    {
      ...held,
      health: {
        ...clearHealth,
        statusApplication: {
          batch: {
            id: {
              runId: held.vacancy.lastRunId,
              source: 'jobicy',
              requestOrdinal: 1,
            },
            memberCount: 1,
            appliedCount: 0,
          },
          recoveryRequired: true,
        },
      },
    },
    {
      ...future,
      authority: {
        ...applied(future.vacancy),
        providerCheckedAt: instant(hour),
      },
    },
    { ...contradictory, authority: fresh.authority },
    {
      ...unavailable,
      authority: { ...applied(unavailable.vacancy), state: 'unavailable' },
    },
  ]);
  env.clock.utcMs = epoch + 24 * hour - 1;
  const selected = await env.run();
  expect(selected).toMatchObject({
    ranked: [],
    unavailable: 6,
    unranked: [
      {
        recordId: fresh.vacancy.identity.recordId,
      },
    ],
  });
  expect(selected.unranked[0]?.reason).toMatch(/.+/u);
  const replay = fixture([
    {
      ...fresh,
      authority: { ...applied(fresh.vacancy), receivedAt: instant(23 * hour) },
    },
  ]);
  replay.clock.utcMs = epoch + 24 * hour;
  expect(await replay.run()).toMatchObject({
    ranked: [],
    unranked: [],
    unavailable: 1,
  });
  expect(env.start).toHaveBeenCalledTimes(0);
  expect(replay.reserve).toHaveBeenCalledTimes(0);
});
