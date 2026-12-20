import {
  candidateProfileSchema,
  prepareRankingDecisionsInputV1,
  reconstructRankingDecisionsRequestV1,
} from '@job-scout/core';
import { expect, it } from 'vitest';
import {
  datasetId,
  example,
  reply,
  sha,
} from './test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from './test-fixtures/source-ranking/emulator.ts';
import {
  applied,
  epoch,
  instant,
  observation,
} from './test-fixtures/source-ranking/records.ts';

it('reuses a settled source rank and preserves its generating witness on rebind', async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const env = await sourceFixture(1, async ({ response }) => {
    entered.resolve(undefined);
    await release.promise;
    response.end(reply());
  });
  const [first, second, third] = [
    observation('41'),
    observation('42'),
    observation('43'),
  ].sort((a, b) => a.identity.recordId.localeCompare(b.identity.recordId));
  if (!first || !second || !third) {
    throw new Error('Expected three distinct retained records');
  }
  const expiring = { ...first, expiresAt: instant(60_000) };
  await env.ingest([third, expiring, second]);
  const firstRecord = await env.retained(first.identity.recordId);
  const originalAuthority = applied(firstRecord);
  const source = env.source();
  await source.recordFixtureAuthority(originalAuthority);
  for (const item of [second, third]) {
    await source.recordFixtureAuthority(
      applied(await env.retained(item.identity.recordId)),
    );
  }

  const ranking = env.run({ itemLimit: 1 });
  let original;
  try {
    await Promise.race([
      entered.promise,
      ranking.then((result) => {
        throw new Error(
          'First rank returned before the controlled POST: ' +
            JSON.stringify(result),
        );
      }),
    ]);
    expect(await env.attempts()).toMatchObject({ size: 1 });
    const overlapping = await env.run({
      itemLimit: 1,
      logicalCommandId: 'overlapping-source-work',
    });
    expect(overlapping.ranked.every(({ reused }) => reused)).toBe(true);
    expect(env.server.requests).toHaveLength(1);
    expect(await env.attempts()).toMatchObject({ size: 1 });
  } finally {
    release.resolve(undefined);
    original = await ranking;
  }
  expect(original).toMatchObject({
    ranked: [
      { recordId: first.identity.recordId, reused: false, priority: 74.921875 },
    ],
    omitted: true,
  });
  expect(original.continuation).toEqual(expect.any(String));

  const originalRank = await env.source().readCurrentRank({
    ...env.access(),
    member: originalAuthority.member,
  });
  if (!originalRank) {
    throw new Error('Expected the settled source rank on independent readback');
  }
  expect(originalRank.applicability).toEqual(originalAuthority.member);
  expect(
    originalRank.generating.participations.map(({ ordinal }) => ordinal),
  ).toEqual([1]);
  const closedBalance = await env.balance();
  expect(
    closedBalance?.meters
      .filter(({ unit }) => unit === 'requests')
      .map(({ remaining }) => remaining),
  ).toEqual([0, 0]);

  const resumed = await env.run({
    itemLimit: 2,
    continuation: original.continuation,
  });
  expect(resumed.ranked).toEqual([]);
  expect(resumed.unranked.map(({ recordId }) => recordId)).toEqual([
    second.identity.recordId,
    third.identity.recordId,
  ]);
  expect(resumed.continuation).toBeNull();
  await env.ingest([]);
  expect(await env.run({ itemLimit: 1 })).toMatchObject({
    ranked: [{ recordId: first.identity.recordId, reused: true }],
  });

  env.advance(1_000);
  const application = {
    ...first.content.application,
    destination: {
      kind: 'employer_ats' as const,
      url: 'https://apply.example/jobs/updated',
    },
  };
  await env.ingest([
    {
      ...expiring,
      sourceUpdatedAt: instant(1_000),
      content: { ...first.content, application },
    },
  ]);
  const revised = await env.retained(first.identity.recordId);
  expect(revised).toMatchObject({ revision: 2, content: { application } });
  const currentAuthority = applied(revised, instant(1_000));
  await env.source().recordFixtureAuthority(currentAuthority);
  expect(await env.run({ itemLimit: 1 })).toMatchObject({
    ranked: [
      { recordId: first.identity.recordId, reused: true, priority: 74.921875 },
    ],
  });

  const rebound = await env.source().readCurrentRank({
    ...env.access(),
    member: currentAuthority.member,
  });
  expect(rebound?.applicability).toEqual(currentAuthority.member);
  expect(rebound?.generating).toMatchObject({
    identity: originalRank.generating.identity,
    rankingInputText: originalRank.generating.rankingInputText,
    spanMap: originalRank.generating.spanMap,
    accepted: originalRank.generating.accepted,
    attempts: originalRank.generating.attempts,
    participations: originalRank.generating.participations,
  });
  expect(rebound?.request).toEqual(originalRank.request);
  const reconstructed = reconstructRankingDecisionsRequestV1(
    originalRank.generating.rankingInputText,
    originalRank.generating.spanMap,
  );
  const bytes = env.server.requests[0]?.body;
  expect(reconstructed?.body).toBe(bytes?.toString('utf8'));
  expect(originalRank.request).toMatchObject({
    bodySha256: sha(bytes ?? Buffer.alloc(0)),
    bodyBytes: bytes?.length,
  });
  expect(env.server.requests).toHaveLength(1);
  expect(await env.attempts()).toMatchObject({ size: 1 });
  expect(await env.balance()).toEqual(closedBalance);
  const changedProfile = candidateProfileSchema.parse({
    ...example.profile,
    profileRevision: 'independent-source-ranking-profile',
  });
  const invalidated = await env.run({ itemLimit: 1, profile: changedProfile });
  expect(invalidated).toMatchObject({
    ranked: [],
    unranked: [{ recordId: first.identity.recordId }],
  });
  expect(invalidated.unranked[0]?.reason).toMatch(/.+/u);
  expect(env.server.requests).toHaveLength(1);

  env.advance(59_000);
  expect(
    await env.source().readCurrentRank({
      ...env.access(),
      member: currentAuthority.member,
    }),
  ).toBeNull();
  await env.source().recordFixtureAuthority({
    ...currentAuthority,
    state: 'purged',
    providerCheckedAt: instant(60_000),
    receivedAt: instant(60_000),
  });
  expect((await env.run({ itemLimit: 1 })).ranked).toEqual([]);
  expect(env.server.requests).toHaveLength(1);
});

it.each(['before authorization', 'after HTTPS start'] as const)(
  'fences physical source dispatch and visibility on durable authority loss %s',
  async (timing) => {
    const vacancy = observation('45');
    let withdrawals = 0;
    const env = await sourceFixture(2, async ({ response }) => {
      if (timing === 'after HTTPS start') {
        await withdraw();
      }
      response.end(reply());
    });
    await env.ingest([vacancy]);
    const evidence = applied(await env.retained(vacancy.identity.recordId));
    await env.source().recordFixtureAuthority(evidence);
    const withdraw = async () => {
      withdrawals += 1;
      env.advance(1_000);
      await env.source().recordFixtureAuthority({
        ...evidence,
        state: 'withdrawn',
        providerCheckedAt: instant(1_000),
        receivedAt: instant(1_000),
      });
    };
    const result = await env.run(
      {},
      timing === 'before authorization' ? withdraw : undefined,
    );
    expect(withdrawals).toBe(1);
    expect(result.ranked).toEqual([]);
    expect(
      await env
        .source()
        .readCurrentRank({ ...env.access(), member: evidence.member }),
    ).toBeNull();
    expect(env.server.errors).toEqual([]);
    if (timing === 'before authorization') {
      expect(env.server.requests).toHaveLength(0);
    } else {
      expect(env.server.requests).toHaveLength(1);
      const attempts = await env.attempts();
      expect(attempts.size).toBe(1);
      expect(attempts.docs[0]?.data()).toMatchObject({
        state: 'settled',
        receipt: { status: 200, observedStart: true },
      });
      expect(
        (await env.balance())?.meters
          .filter(({ unit }) => unit === 'requests')
          .map(({ remaining }) => remaining),
      ).toEqual([1, 1]);
    }
  },
);

it('keeps an over-bound permitted vacancy displayable without reserving', async () => {
  const text = 'Maintain reliable systems. ' + 'é'.repeat(22_000) + '.';
  const vacancy = observation('46', {
    description: {
      coverage: 'full_as_supplied',
      format: 'text',
      original: text,
      text,
    },
  });
  expect(
    prepareRankingDecisionsInputV1(example.profile, {
      datasetId,
      campaignId: 'source-size-preflight',
      caseId: vacancy.identity.recordId,
      observation: vacancy,
      revision: 1,
    }),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'projection_too_large' },
  });
  const env = await sourceFixture(2, () => {
    throw new Error(
      'An oversized source projection reached the HTTPS listener',
    );
  });
  await env.ingest([vacancy]);
  const evidence = applied(await env.retained(vacancy.identity.recordId));
  await env.source().recordFixtureAuthority(evidence);
  const before = await env.balance();
  const deferred = await env.run();
  expect(deferred).toMatchObject({
    ranked: [],
    unavailable: 0,
    unranked: [{ recordId: vacancy.identity.recordId }],
  });
  expect(deferred.unranked[0]?.reason).toMatch(/size|large/u);
  expect(await env.attempts()).toMatchObject({ size: 0 });
  expect(env.server.requests).toHaveLength(0);
  expect(await env.balance()).toEqual(before);
  expect(
    (await env.retained(vacancy.identity.recordId)).content.description.text,
  ).toBe(text);
});

it.each(['current', 'source lost', 'allowance closed'] as const)(
  'resumes a due retry and fences it after source or allowance loss (%s)',
  async (authority) => {
    let starts = 0;
    const env = await sourceFixture(
      authority === 'allowance closed' ? 1 : 2,
      ({ response }) => {
        starts += 1;
        if (starts === 1) {
          response.writeHead(429, { 'Retry-After': '60' });
          response.end('{}');
          return;
        }
        response.end(reply());
      },
    );
    const vacancy = observation('51');
    const { recordId } = vacancy.identity;
    await env.ingest([vacancy]);
    const evidence = applied(await env.retained(recordId));
    await env.source().recordFixtureAuthority(evidence);
    const first = await env.run({ deadlineMs: 20_000 });
    expect(first).toMatchObject({
      ranked: [],
      unranked: [{ recordId, nextEligibleAtMs: epoch + 60_000 }],
    });
    const initial = await env.attempts();
    expect(initial.size).toBe(1);
    const firstAttempt = initial.docs[0];
    expect(firstAttempt?.data()).toMatchObject({
      state: 'settled',
      receipt: { status: 429, retryAfterMs: 60_000 },
    });
    expect(env.server.requests).toHaveLength(1);
    const debit = await env.balance();

    env.advance(30_000);
    const early = await env.run({
      deadlineMs: 40_000,
      logicalCommandId: 'source-retry-later-command',
    });
    expect(early.ranked).toEqual([]);
    expect(env.server.requests).toHaveLength(1);
    env.advance(30_000);
    if (authority === 'source lost') {
      await env.source().recordFixtureAuthority({
        ...evidence,
        state: 'unavailable',
        providerCheckedAt: instant(60_000),
        receivedAt: instant(60_000),
      });
    }

    const retryCommandId = 'source-retry-due-command';
    const resumed = await env.run({ logicalCommandId: retryCommandId });
    const journal = await env.attempts();
    expect(
      journal.docs.find(({ id }) => id === firstAttempt?.id)?.data(),
    ).toEqual(firstAttempt?.data());
    if (authority === 'current') {
      expect(resumed.ranked).toMatchObject([{ recordId, reused: false }]);
      expect(journal.size).toBe(2);
      expect(env.server.requests).toHaveLength(2);
      expect(
        (await env.balance())?.meters
          .filter(({ unit }) => unit === 'requests')
          .map(({ remaining }) => remaining),
      ).toEqual([0, 0]);
      const readback = await env
        .source()
        .readCurrentRank({ ...env.access(), member: evidence.member });
      expect(
        readback?.generating.participations.map((entry) => [
          entry.ordinal,
          entry.logicalCommandId,
        ]),
      ).toEqual([
        [1, 'source-worker-opportunity'],
        [2, retryCommandId],
      ]);
    } else {
      expect(resumed.ranked).toEqual([]);
      if (authority === 'source lost') {
        expect(resumed.unavailable).toBe(1);
      } else {
        expect(resumed.unranked).toMatchObject([{ recordId }]);
        expect(resumed.unranked[0]?.reason).toMatch(/.+/u);
      }
      expect(journal.size).toBe(1);
      expect(env.server.requests).toHaveLength(1);
      expect(await env.balance()).toEqual(debit);
    }
  },
);
