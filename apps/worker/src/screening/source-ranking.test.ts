import { prepareRankingInputV1, type IngestedVacancy } from '@job-scout/core';
import type {
  SourceRankingAuthority,
  SourceRankingRepository,
} from '@job-scout/firestore';
import { expect, it, vi } from 'vitest';
import {
  runSourceRanking,
  type SourceRankingCommand,
} from './source-ranking.ts';
import {
  applied,
  datasetId,
  observation,
  profile,
  retained,
  startUtc,
  storage,
} from './test-fixtures/source-ranking/records.ts';

function unexpected(): never {
  throw new Error('Unexpected effect in source ranking unit scenario');
}

function offlineUnit(
  records: readonly IngestedVacancy[],
  authority: ReadonlyMap<string, SourceRankingAuthority>,
) {
  const select = vi.fn<SourceRankingRepository['select']>(
    ({ continuation, limit, maxReads }) => {
      const start = continuation === null ? 0 : Number(continuation);
      const end = Math.min(start + Math.min(limit, maxReads), records.length);
      return Promise.resolve({
        members: records.slice(start, end),
        continuation: end < records.length ? String(end) : null,
        omitted: end < records.length,
      });
    },
  );
  const readCurrent = vi
    .fn<SourceRankingRepository['readCurrent']>()
    .mockResolvedValue(null);
  const rebind = vi.fn<SourceRankingRepository['rebind']>(unexpected);
  const reserve = vi.fn<SourceRankingRepository['reserve']>(unexpected);
  const command: SourceRankingCommand = {
    datasetId,
    sessionId: 'source-offline-unit',
    logicalCommandId: 'source-offline-unit-1',
    scopeId: 'closed-fixture-window',
    ledgerGeneration: 'closed-fixture-generation',
    profile,
    maxInputTokens: 7_000,
    remaining: {
      requests: 0,
      inputTokens: 0,
      completionTokens: 0,
      combinedTokens: 0,
    },
    storage,
    limit: records.length,
    deadlineMs: 5_001,
    continuation: null,
  };
  const signal = new AbortController().signal;
  const repository: SourceRankingRepository = {
    screening: {
      acquire: () =>
        Promise.resolve({ kind: 'refused', reason: 'quota_exhausted' }),
      close: unexpected,
      recoverAllowance: unexpected,
      readAllowance: () => Promise.resolve(null),
      readCase: unexpected,
      readAttempt: unexpected,
      registerWork: unexpected,
      claimAndReserve: unexpected,
      markDispatchAuthorized: unexpected,
      confirmDispatch: unexpected,
      settleAttempt: unexpected,
      dispose: () => Promise.resolve(),
    },
    select,
    readAuthority: ({ identity }) =>
      Promise.resolve(authority.get(identity.recordId) ?? null),
    readCurrent,
    rebind,
    register: unexpected,
    reserve,
    authorize: unexpected,
    confirm: unexpected,
    settle: unexpected,
    inventory: unexpected,
    cleanup: unexpected,
  };
  let utc = startUtc + 1_000;
  return {
    command,
    select,
    readCurrent,
    rebind,
    reserve,
    setUtc: (value: number) => {
      utc = value;
    },
    effects: {
      repository,
      now: () => 0,
      utcNow: () => utc,
      signal,
      offlineTransport: {
        port: 1,
        ca: '',
        resolve: unexpected,
        observeStart: unexpected,
      },
      loadCredential: unexpected,
      wait: unexpected,
    },
  };
}

it('continues bounded retained work without losing eligible vacancies', async () => {
  const records = [retained('41'), retained('42'), retained('43')];
  const authority = new Map(
    records.map((record) => [record.identity.recordId, applied(record)]),
  );
  const env = offlineUnit(records, authority);
  const first = await runSourceRanking(
    {
      ...env.command,
      limit: 1,
    },
    env.effects,
  );
  expect(first.members.map(({ identity }) => identity)).toEqual([
    records[0]?.identity,
  ]);
  expect(first.omitted).toBe(true);
  expect(first.continuation).not.toBeNull();

  const next = await runSourceRanking(
    {
      ...env.command,
      logicalCommandId: 'source-offline-unit-2',
      continuation: first.continuation,
    },
    env.effects,
  );
  expect(next.members.map(({ identity }) => identity)).toEqual(
    records.slice(1).map(({ identity }) => identity),
  );
  expect(next.omitted).toBe(false);
  expect(next.continuation).toBeNull();
  expect(env.reserve).toHaveBeenCalledTimes(0);
});

it('keeps an active retained vacancy displayable when the encoded ranking input exceeds its ceiling', async () => {
  const text = 'Maintain reliable platform services. '.repeat(1_200).trim();
  const record = retained('45', {
    coverage: 'full_as_supplied',
    format: 'text',
    original: text,
    text,
  });
  const oversized = prepareRankingInputV1(profile, {
    datasetId,
    campaignId: 'source-ranking-large',
    caseId: record.identity.recordId,
    observation: observation(record),
    revision: record.revision,
  });
  expect(oversized).toEqual({
    kind: 'unresolved',
    problem: { code: 'projection_too_large', field: 'request' },
  });
  const env = offlineUnit(
    [record],
    new Map([[record.identity.recordId, applied(record)]]),
  );
  const actual = await runSourceRanking(env.command, env.effects);
  expect(
    actual.members.map(({ identity, kind }) => ({ identity, kind })),
  ).toEqual([{ identity: record.identity, kind: 'unranked' }]);
  expect(actual.held).toBe(0);
  expect(env.reserve).toHaveBeenCalledTimes(0);
});

it('gates retained work on applied fresh authority and reports unresolved outcomes', async () => {
  const fresh = retained('51');
  const unchecked = retained('52');
  const withdrawn = retained('53');
  const future = retained('54');
  const contradictory = retained('55');
  const pending = retained('56');
  const records = [fresh, unchecked, withdrawn, future, contradictory, pending];
  const authority = new Map<string, SourceRankingAuthority>([
    [fresh.identity.recordId, applied(fresh)],
    [
      withdrawn.identity.recordId,
      { ...applied(withdrawn), state: 'unavailable' },
    ],
    [
      future.identity.recordId,
      applied(future, startUtc + 2_000, startUtc + 500),
    ],
    [
      contradictory.identity.recordId,
      { ...applied(unchecked), state: 'active' },
    ],
    [pending.identity.recordId, { ...applied(pending), state: 'pending' }],
  ]);
  const env = offlineUnit(records, authority);
  const initial = await runSourceRanking(env.command, env.effects);
  expect(
    initial.members.map(({ identity, kind }) => ({ identity, kind })),
  ).toEqual([{ identity: fresh.identity, kind: 'unranked' }]);
  expect(initial.held).toBe(5);
  expect(env.readCurrent).toHaveBeenCalledTimes(1);

  env.setUtc(startUtc + 500 + 86_400_000);
  const equalReplay = await runSourceRanking(env.command, env.effects);
  expect(equalReplay.members).toEqual([]);
  expect(equalReplay.held).toBe(6);
  expect(env.readCurrent).toHaveBeenCalledTimes(1);
  expect(env.reserve).toHaveBeenCalledTimes(0);
});

it('invalidates incompatible ranks and keeps displayable work unranked', async () => {
  const record = retained('61');
  const evidence = applied(record);
  const env = offlineUnit(
    [record],
    new Map([[record.identity.recordId, evidence]]),
  );
  const differentRevision = {
    ...profile,
    profileRevision: 'independent-profile-r2',
  };
  const result = await runSourceRanking(
    { ...env.command, profile: differentRevision, maxInputTokens: 9_000 },
    env.effects,
  );
  expect(
    result.members.map(({ identity, kind }) => ({ identity, kind })),
  ).toEqual([{ identity: record.identity, kind: 'unranked' }]);
  const query = env.readCurrent.mock.calls[0]?.[0];
  expect(query?.identity.profile.profileRevision).toBe(
    differentRevision.profileRevision,
  );
  expect(query?.expected.member).toEqual(evidence.member);
  expect(env.rebind).toHaveBeenCalledTimes(0);
  expect(env.reserve).toHaveBeenCalledTimes(0);
});
