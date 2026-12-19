import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import * as agent from './index.ts';
import fixture from './test-fixtures/ranking-decisions/response.json' with { type: 'json' };

const request = z
  .object({
    questions: z
      .object({
        'p1-priority-b': z.object({ criteria: z.array(z.string()) }),
      })
      .loose(),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          '../../core/src/test-fixtures/ranking-decisions/request.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );
const requestSha =
  '10c0a89bb1a0841494e214f4fd264e7c3468de313cbb1d7fa570b2d5ace73d21';
const expected = {
  attemptId: 'synthetic-decisions-attempt',
  bodySha256: requestSha,
  questions: request.questions,
  spanMap: [
    [1, 0, 48],
    [1, 49, 80],
  ],
};
const exactUsage = {
  requests: 1,
  inputTokens: 871,
  completionTokens: 0,
  combinedTokens: 871,
};
const priorityKey = 'p1-priority-b';
const priority = {
  ...fixture.answers[priorityKey],
  legend: Object.fromEntries(request.questions[priorityKey].criteria.entries()),
};
const valid = {
  ...fixture,
  answers: { ...fixture.answers, [priorityKey]: priority },
};
const wire = JSON.stringify(valid);

function expectNoObservation(result: unknown) {
  const { observation } = z.object({ observation: z.unknown() }).parse(result);
  if (observation !== null) {
    expect(observation).toMatchObject({
      attributable: false,
      rawScore: null,
      result: null,
    });
  }
}

function decode(
  body: string | Buffer | null,
  status = 200,
  binding = expected,
) {
  const decodeResponse: unknown = Reflect.get(
    agent,
    'decodeRankingDecisionsResponseV1',
  );
  if (typeof decodeResponse !== 'function') {
    throw new Error('Pending Agent export decodeRankingDecisionsResponseV1');
  }
  const result: unknown = Reflect.apply(decodeResponse, undefined, [
    expected,
    {
      attemptId: binding.attemptId,
      bodySha256: binding.bodySha256,
      status,
      body: typeof body === 'string' ? Buffer.from(body) : body,
    },
  ]);
  return result;
}

function priorityBody(values: Partial<typeof priority>) {
  return JSON.stringify({
    ...valid,
    answers: { ...valid.answers, [priorityKey]: { ...priority, ...values } },
  });
}

it('separates strict answers raw score refusal and usage', () => {
  expect(decode(wire)).toMatchObject({
    receipt: {
      completion: 'evidenced',
      metering: { kind: 'reliable', exact: exactUsage },
    },
    observation: {
      attributable: true,
      rawScore: 3.74609375,
      disposition: 'valid',
      result: {
        id: 'p1',
        rawScore: 3.74609375,
        priority: 74.921875,
        technical: 'direct',
        eligibility: 'uncertain',
        reason: 'experience_gap',
        excerpt: { choice: 'sentence_2', span: [1, 49, 80] },
      },
    },
  });
  const zero = priorityBody({
    score: 0,
    probabilities: { 0: 1, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
  });
  expect(decode(zero)).toMatchObject({
    observation: { rawScore: 0, result: { rawScore: 0, priority: 0 } },
  });
  const withinTolerance = priorityBody({ score: 3.7461 });
  expect(decode(withinTolerance)).toMatchObject({
    observation: { rawScore: 3.7461, disposition: 'valid' },
  });
  const abstained = structuredClone(valid);
  abstained.answers['p1-technical'].probabilities = {
    direct: 0.499997,
    transfer: 0.500003,
    unrelated: 0,
    uncertain: 0,
  };
  abstained.answers['p1-evidence'] = {
    type: 'choice',
    choice: 'insufficient',
    confidence: 1,
    probabilities: { sentence_1: 0, sentence_2: 0, insufficient: 1 },
  };
  expect(decode(JSON.stringify(abstained))).toMatchObject({
    observation: { result: { excerpt: { choice: 'insufficient' } } },
  });
  const contradictory = JSON.stringify({
    ...valid,
    usage: { ...valid.usage, total_tokens: valid.usage.total_input_tokens + 1 },
  });
  expect(decode(contradictory)).toMatchObject({
    receipt: { metering: { kind: 'contradictory' } },
    observation: { rawScore: 3.74609375, disposition: 'valid' },
  });
});

it.each([
  ['wrong answer type', { type: 'choice' }],
  ['foreign legend', { legend: { ...priority.legend, 4: 'Different rubric' } }],
  ['score outside the ordinal domain', { score: 5.01 }],
  ['expectation outside tolerance', { score: 3.74611 }],
  [
    'probability sum outside tolerance',
    { probabilities: { ...priority.probabilities, 0: 0.00002 } },
  ],
  [
    'invalid probability bounds with unchanged sum',
    {
      probabilities: { ...priority.probabilities, 0: -0.01, 1: 0.02, 2: -0.01 },
    },
  ],
  ['confidence outside [0,1]', { confidence: 1.01 }],
] as const)(
  'rejects priority evidence with %s but retains usage',
  (_case, patch) => {
    expect(decode(priorityBody(patch))).toMatchObject({
      receipt: { metering: { kind: 'reliable', exact: exactUsage } },
      observation: { attributable: false, rawScore: null, result: null },
    });
  },
);

it.each([
  ['missing answer', undefined],
  ['foreign option', { ...valid.answers['p1-eligibility'], choice: 'remote' }],
  [
    'incomplete probability domain',
    { ...valid.answers['p1-eligibility'], probabilities: { uncertain: 1 } },
  ],
  [
    'nonmaximal selection',
    {
      ...valid.answers['p1-eligibility'],
      probabilities: { conflict: 0.6, uncertain: 0.4, no_conflict: 0 },
    },
  ],
])(
  'keeps uniquely attributable priority with %s in an auxiliary answer',
  (_case, answer) => {
    const body = JSON.stringify({
      ...valid,
      answers: { ...valid.answers, 'p1-eligibility': answer },
    });
    expect(decode(body)).toMatchObject({
      receipt: { metering: { exact: exactUsage } },
      observation: { attributable: true, rawScore: 3.74609375, result: null },
    });
  },
);

it.each([
  [
    'escaped duplicate key',
    wire.replace('"answers":{', '"answers":{"p1-\\u0070riority-b":{},'),
  ],
  [
    'duplicate nested probability key',
    wire.replace('"probabilities":{"0":0', '"probabilities":{"0":0,"0":0'),
  ],
  [
    'foreign answer key',
    wire.replace('"answers":{', '"answers":{"p2-priority-b":{},'),
  ],
  [
    'overflowing numeric lexeme',
    wire.replace('"confidence":0.6', '"confidence":1e999'),
  ],
  ['multiple objects', wire + '{}'],
  ['malformed JSON', wire.slice(0, -1)],
  [
    'invalid UTF-8',
    Buffer.concat([Buffer.from(wire), Buffer.from([0xc3, 0x28])]),
  ],
  ['over-limit body', wire + ' '.repeat(256 * 1024)],
])('provides no attributable raw score from %s', (_case, body) => {
  expectNoObservation(decode(body));
});

it('rejects a foreign attempt without erasing independently proven transport facts', () => {
  expectNoObservation(
    decode(wire, 200, { ...expected, attemptId: 'foreign-attempt' }),
  );
  expectNoObservation(
    decode(wire, 200, { ...expected, bodySha256: 'f'.repeat(64) }),
  );
});

it.each([
  [400, '{"error":{"code":"safety","message":"Synthetic block"}}', 'refused'],
  [
    200,
    '{"answers":{},"prompt_feedback":{"block_reason":"blocklist"}}',
    'refused',
  ],
  [
    400,
    '{"error":{"code":"invalid_argument","message":"Synthetic rejection"}}',
    'provider_rejection',
  ],
  [0, null, 'transport_failure'],
] as const)(
  'classifies wire status %i independently of rank (%s)',
  (status, body, disposition) => {
    const result = decode(body, status);
    expect(result).toMatchObject({
      receipt: { disposition, completion: 'unproven' },
    });
    expectNoObservation(result);
  },
);
