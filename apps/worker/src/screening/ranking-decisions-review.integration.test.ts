import { expect, it } from 'vitest';
import {
  campaign,
  limit,
  rank,
  reply,
  usage,
} from './test-fixtures/ranking-decisions/campaign.ts';
import { decisionsEvaluation } from './test-fixtures/ranking-decisions/evaluation.ts';
import type { CapturedPost } from './test-fixtures/ranking-decisions/https.ts';

it('withholds a tampered Gemini result even when its structure and raw score are valid', async () => {
  const env = await decisionsEvaluation(({ response }) => {
    response.end(reply());
  });
  const scenario = campaign('decisions-accepted-witness');
  expect(await env.run(scenario)).toMatchObject({
    kind: 'completed',
    trace: { metrics: { accepted: 1, observedStarts: 1 } },
  });
  const [row] = (await env.db.collection('screeningWork').limit(1).get()).docs;
  if (!row) {
    throw new Error('Missing accepted work row');
  }
  for (const change of [
    { technical: 'transfer' },
    { eligibility: 'conflict' },
    { reason: 'outside_scope' },
    { excerpt: { choice: 'sentence_1', span: [1, 0, 48] } },
  ]) {
    await row.ref.update({ accepted: { ...rank, ...change } });
    expect(await env.run(scenario)).toMatchObject({
      kind: 'completed',
      trace: { metrics: { accepted: 0, observedStarts: 0 } },
    });
  }
  await row.ref.update({ accepted: rank });
  expect(await env.run(scenario)).toMatchObject({
    kind: 'completed',
    trace: { metrics: { accepted: 1, observedStarts: 0 } },
  });
  expect(env.server.requests).toHaveLength(1);
}, 90_000);

it('reports an unconfirmed overrun and closes its allowance on fence recovery', async () => {
  const arrived = Promise.withResolvers<CapturedPost>();
  const env = await decisionsEvaluation((post) => {
    arrived.resolve(post);
  });
  const scenario = campaign('decisions-unconfirmed-overrun');
  const active = env.run(scenario);
  const observed = await Promise.race([
    arrived.promise,
    active.then((result) => ({ result })),
  ]);
  if (!('response' in observed)) {
    throw new Error('Expected the authorized synthetic request');
  }
  env.denyMutations();
  const body: unknown = JSON.parse(reply());
  if (!body || typeof body !== 'object') {
    throw new Error('Invalid synthetic response fixture');
  }
  observed.response.end(
    JSON.stringify({
      ...body,
      usage: {
        total_input_tokens: 10_000,
        total_output_tokens: usage.completionTokens,
        total_tokens: 10_000,
      },
    }),
  );
  expect(await active).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: {
        accepted: 0,
        observedStarts: 1,
        conservative: {
          requests: 1,
          inputTokens: 10_000,
          combinedTokens: 10_000,
        },
      },
      attempts: [
        {
          state: 'uncertain',
          metering: { effectiveDebit: { inputTokens: 10_000 } },
        },
      ],
    },
  });
  expect(await env.balance()).toMatchObject({
    'input-minute': limit.inputTokens - 9_256,
  });

  env.allowMutations();
  env.advance(2_461_000);
  expect(
    await env.run(campaign('decisions-overrun-recovered-fence')),
  ).toMatchObject({
    kind: 'completed',
    trace: { metrics: { accepted: 0, observedStarts: 0 } },
  });
  const [ledger] = (await env.db.collection('screeningQuota').limit(1).get())
    .docs;
  expect(ledger?.data()).toMatchObject({ closed: true });
  expect(env.server.requests).toHaveLength(1);
}, 90_000);
