import {
  prepareGroqRankingAttemptV1,
  runGroqRankingAttemptV1,
} from '@job-scout/agent';
import { rankingAnalysisIdentitySchema, rankingVersion } from '@job-scout/core';
import { expect, it } from 'vitest';
import { fixtureVacancy } from '../ingestion/test-fixtures/jobicy-feed/envelopes.ts';
import { runSourceRanking } from './source-ranking.ts';
import {
  rank,
  reply,
  syntheticCredential,
} from './test-fixtures/ranking/evaluation.ts';
import { workerFixture } from './test-fixtures/source-ranking/emulator.ts';
import {
  observation,
  project,
} from './test-fixtures/source-ranking/records.ts';

it('validates the source revision fixture and its controlled singleton completion', async () => {
  const body = reply(JSON.stringify(rank));
  const env = await workerFixture(({ response }) => {
    response.end(body);
    return Promise.resolve();
  });
  const first = await env.ingest(fixtureVacancy);
  env.advance(1_000);
  const revision = await env.ingest({
    ...fixtureVacancy,
    url: 'https://jobicy.com/jobs/17-renamed-application-link',
  });
  expect(revision.identity).toEqual(first.identity);
  expect(revision.changeFields).toEqual(['application']);
  expect(revision.revision).toBe(first.revision + 1);
  expect(revision.contentHash).not.toBe(first.contentHash);
  expect(revision.firstRunId).toBe(first.firstRunId);
  expect(revision.lastRunId).not.toBe(first.lastRunId);
  const before = project(observation(first), first.revision);
  const after = project(observation(revision), revision.revision);
  expect(before.rankingInputText).toBe(after.rankingInputText);
  expect(before.identity.provenance).not.toBe(after.identity.provenance);
  const prepared = prepareGroqRankingAttemptV1(after, {
    model: 'openai/gpt-oss-120b',
    maxInputTokens: 7_000,
    maxCompletionTokens: 1_200,
  });
  if (prepared.kind !== 'ok') {
    throw new Error(
      'Expected the source fixture to fit the singleton request route',
    );
  }
  const signal = new AbortController().signal;
  const response = await runGroqRankingAttemptV1(prepared.value, {
    now: () => 1,
    signal,
    executionDeadlineMs: 3_000,
    cleanupDeadlineMs: 3_500,
    credential: syntheticCredential,
    offlineTransport: env.server.transport,
    authorizeAndStart(start) {
      expect(start({ signal, expiresAtMs: 3_000, isCurrent: () => true })).toBe(
        true,
      );
      return Promise.resolve();
    },
  });
  expect(env.server.starts).toHaveLength(1);
  expect(response.receipt.terminal).toBe('verified');
  expect(response.receipt.envelope).toBe('attributable');
  expect(response.receipt.metering.kind).toBe('reliable');
  expect(response.observation?.result).toEqual(rank);
});

it('reuses one settled rank through repeat overlap interruption and provenance rebind', async () => {
  const env = await workerFixture(({ response }) => {
    response.end(reply(JSON.stringify(rank)));
    return Promise.resolve();
  }, 1);
  const first = await env.ingest(fixtureVacancy);
  await env.activate(first);
  const initial = env.open('source-initial');
  const generated = await runSourceRanking(initial.command, initial.effects);
  expect(generated.members).toEqual([
    { identity: first.identity, kind: 'new', rank },
  ]);
  expect(env.server.starts).toHaveLength(1);
  const attempts = await env.attempts();
  expect(attempts).toHaveLength(1);
  const accepted = attempts[0];
  if (accepted === undefined) {
    throw new Error('Expected the settled source attempt');
  }
  expect(accepted.ordinal).toBe(1);
  expect(accepted.state).toBe('settled');
  expect(accepted.receipt?.terminal).toBe('verified');
  expect(accepted.receipt?.envelope).toBe('attributable');
  const originalWork = await env.work(accepted.workKey);
  const originalProjection = project(observation(first), first.revision);
  expect(originalWork.get('rankingInputText')).toBe(
    originalProjection.rankingInputText,
  );
  expect(originalWork.get('identity.provenance')).toBe(
    originalProjection.identity.provenance,
  );
  const charged = await env.allowance();
  expect(
    charged?.meters.find(({ unit }) => unit === 'requests')?.remaining,
  ).toBe(0);

  const revision = await env.ingest({
    ...fixtureVacancy,
    url: 'https://jobicy.com/jobs/17-renamed-application-link',
  });
  expect(revision.identity).toEqual(first.identity);
  expect(revision.revision).toBe(first.revision + 1);
  expect(revision.contentHash).not.toBe(first.contentHash);
  expect(revision.firstSeenAt).toBe(first.firstSeenAt);
  const revisedProjection = project(observation(revision), revision.revision);
  expect(revisedProjection.rankingInputText).toBe(
    originalProjection.rankingInputText,
  );
  expect(revisedProjection.identity.provenance).not.toBe(
    originalProjection.identity.provenance,
  );
  const currentEvidence = await env.activate(revision);

  const replay = env.open('source-replay');
  const overlapping = env.open('source-overlap');
  const overlap = await Promise.all([
    runSourceRanking(
      {
        ...replay.command,
        remaining: {
          requests: 0,
          inputTokens: 0,
          completionTokens: 0,
          combinedTokens: 0,
        },
      },
      replay.effects,
    ),
    runSourceRanking(overlapping.command, overlapping.effects),
  ]);
  expect(
    overlap
      .flatMap(({ members }) => members)
      .some(({ kind }) => kind === 'reused'),
  ).toBe(true);
  const interrupted = env.open('source-interrupted');
  const cancellation = new AbortController();
  const repository = interrupted.effects.repository;
  await runSourceRanking(interrupted.command, {
    ...interrupted.effects,
    signal: cancellation.signal,
    repository: {
      ...repository,
      async select(input) {
        const selected = await repository.select(input);
        cancellation.abort();
        return selected;
      },
    },
  });
  expect(cancellation.signal.aborted).toBe(true);
  const restart = env.open('source-restart');
  const reused = await runSourceRanking(restart.command, restart.effects);
  expect(reused.members).toEqual([
    { identity: first.identity, kind: 'reused', rank },
  ]);
  expect(env.server.starts).toHaveLength(1);
  expect(await env.attempts()).toEqual(attempts);
  expect(await env.allowance()).toEqual(charged);
  const reboundWork = await env.work(accepted.workKey);
  expect(reboundWork.get('identity')).toEqual(originalWork.get('identity'));
  expect(reboundWork.get('accepted')).toEqual(originalWork.get('accepted'));
  expect(reboundWork.get('participations')).toEqual(
    originalWork.get('participations'),
  );
  expect(reboundWork.get('rankingInputText')).toBe(
    originalProjection.rankingInputText,
  );
  const independentlyRead = await restart.effects.repository.readCurrent({
    schemaVersion: rankingVersion,
    identity: rankingAnalysisIdentitySchema.parse(originalWork.get('identity')),
    expected: currentEvidence,
  });
  expect(independentlyRead?.applicability?.current).toEqual(
    currentEvidence.member,
  );
  expect(independentlyRead?.applicability?.freshUntilMs).toBe(
    Date.parse(currentEvidence.providerCheckedAt) + 86_400_000,
  );

  const profileChanged = env.open('source-profile-changed');
  const invalidated = await runSourceRanking(
    {
      ...profileChanged.command,
      profile: {
        ...profileChanged.command.profile,
        profileRevision: 'valid-synthetic-revision-2',
      },
    },
    profileChanged.effects,
  );
  expect(
    invalidated.members.map(({ identity, kind }) => ({ identity, kind })),
  ).toEqual([{ identity: first.identity, kind: 'unranked' }]);
  expect(await env.attempts()).toEqual(attempts);
  expect(env.server.starts).toHaveLength(1);
});

it.each(['trusted', 'missing', 'reset'] as const)(
  'preserves source retry eligibility and debit through continuation and authority loss (%s)',
  async (scenario) => {
    let responses = 0;
    const env = await workerFixture(({ response }) => {
      responses += 1;
      if (responses === 1) {
        response.writeHead(
          429,
          scenario === 'missing' ? {} : { 'Retry-After': '8' },
        );
        response.end('{}');
        return Promise.resolve();
      }
      response.end(reply(JSON.stringify(rank)));
      return Promise.resolve();
    });
    const record = await env.ingest(fixtureVacancy);
    await env.activate(record);
    const first = env.open('source-retry-first');
    const deferred = await runSourceRanking(first.command, first.effects);
    expect(deferred.members.map(({ kind }) => kind)).toEqual(['unranked']);
    expect(env.server.starts).toHaveLength(1);
    const attempted = await env.attempts();
    expect(attempted).toHaveLength(1);
    expect(attempted[0]?.receipt?.status).toBe(429);
    if (scenario === 'missing') {
      expect(attempted[0]?.receipt?.retryAfterMs).toBeUndefined();
    } else {
      expect(attempted[0]?.receipt?.retryAfterMs).toBe(8_000);
    }
    const reserved = await env.allowance();
    expect(
      reserved?.meters.find(({ unit }) => unit === 'requests')?.remaining,
    ).toBe(3);

    const tooEarly = env.open('source-retry-too-early');
    await runSourceRanking(tooEarly.command, tooEarly.effects);
    expect(env.server.starts).toHaveLength(1);
    expect(await env.attempts()).toEqual(attempted);
    env.advance(8_000);
    const due = env.open(
      'source-retry-due',
      scenario === 'reset' ? 'reset' : 'current',
    );
    const retried = await runSourceRanking(due.command, due.effects);
    if (scenario !== 'trusted') {
      expect(retried.members.map(({ kind }) => kind)).toEqual(['unranked']);
      expect(env.server.starts).toHaveLength(1);
      expect(await env.attempts()).toEqual(attempted);
      expect(
        (await env.allowance())?.meters.find(({ unit }) => unit === 'requests')
          ?.remaining,
      ).toBe(3);
      return;
    }
    expect(retried.members).toEqual([
      { identity: record.identity, kind: 'new', rank },
    ]);
    const settled = (await env.attempts()).sort(
      (left, right) => left.ordinal - right.ordinal,
    );
    expect(settled).toHaveLength(2);
    expect(settled[0]).toEqual(attempted[0]);
    expect(settled[1]?.ordinal).toBe(2);
    expect(settled[1]?.logicalCommandId).toBe('source-retry-due');
    expect(settled[1]?.receipt?.terminal).toBe('verified');
    expect(settled[1]?.receipt?.receiptDigest).not.toBe(
      settled[0]?.receipt?.receiptDigest,
    );
    const after = await env.allowance();
    expect(
      after?.meters.find(({ unit }) => unit === 'requests')?.remaining,
    ).toBe(2);
  },
  60_000,
);
