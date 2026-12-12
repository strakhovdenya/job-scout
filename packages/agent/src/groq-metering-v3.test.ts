import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { readGroqResponse } from './screening-transport/groq-response.ts';

function receipt(usage: unknown) {
  const body = Buffer.from(
    JSON.stringify({
      model: 'openai/gpt-oss-20b',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '{"items":[]}' },
        },
      ],
      usage,
    }),
  );
  const observed = readGroqResponse({
    status: 200,
    body,
    retryAfter: undefined,
  });
  expect(observed.digest).toBe(createHash('sha256').update(body).digest('hex'));
  expect(observed.kind).toBe('text');
  return observed;
}

it('preserves attributable meter evidence across contradictory or missing counts', () => {
  const contradictory = receipt({
    prompt_tokens: 5_200,
    completion_tokens: 300,
    total_tokens: 200,
  });
  expect(contradictory.usage).toBeNull();
  expect.soft(contradictory).toMatchObject({
    metering: {
      kind: 'contradictory',
      lowerBound: {
        inputTokens: 5_200,
        completionTokens: 300,
        combinedTokens: 5_500,
      },
    },
  });
  expect(contradictory).not.toHaveProperty('metering.exact.combinedTokens');

  const belowReserve = receipt({
    prompt_tokens: 4_200,
    completion_tokens: 300,
    total_tokens: 200,
  });
  expect.soft(belowReserve).toMatchObject({
    metering: {
      kind: 'contradictory',
      lowerBound: {
        inputTokens: 4_200,
        completionTokens: 300,
        combinedTokens: 4_500,
      },
    },
  });
  expect(belowReserve).not.toHaveProperty('metering.exact.combinedTokens');

  const absent = receipt(null);
  expect(absent.usage).toBeNull();
  expect(absent).not.toHaveProperty('metering.exact.inputTokens');
  expect(absent).not.toHaveProperty('metering.lowerBound.combinedTokens');
});

it('preserves unaffected units and counts the reasoning subset once', () => {
  const complete = receipt({
    prompt_tokens: 520,
    completion_tokens: 300,
    total_tokens: 820,
    completion_tokens_details: { reasoning_tokens: 270 },
  });
  expect(complete.usage).toEqual({
    requests: 1,
    inputTokens: 520,
    completionTokens: 300,
    combinedTokens: 820,
  });
  expect.soft(complete).toMatchObject({
    metering: { kind: 'reliable', exact: { combinedTokens: 820 } },
  });

  const malformed = receipt({
    prompt_tokens: 520,
    completion_tokens: '300',
    completion_tokens_details: { reasoning_tokens: 270 },
  });
  expect.soft(malformed).toMatchObject({
    metering: {
      kind: 'partial',
      exact: { inputTokens: 520 },
      lowerBound: { completionTokens: 270, combinedTokens: 790 },
    },
  });
  expect(malformed).not.toHaveProperty('metering.exact.completionTokens');
  expect(malformed).not.toHaveProperty('metering.exact.combinedTokens');

  const impossibleSubset = receipt({
    prompt_tokens: 520,
    completion_tokens: 30,
    total_tokens: 550,
    completion_tokens_details: { reasoning_tokens: 270 },
  });
  expect(impossibleSubset).toMatchObject({
    metering: {
      kind: 'contradictory',
      lowerBound: {
        inputTokens: 520,
        completionTokens: 270,
        combinedTokens: 790,
      },
    },
  });
  expect(impossibleSubset).not.toHaveProperty('metering.exact.combinedTokens');
});

it('keeps a safe component when the total usage cannot be represented', () => {
  const overflow = receipt({
    prompt_tokens: Number.MAX_SAFE_INTEGER,
    completion_tokens: 1,
  });
  expect(overflow).toMatchObject({
    metering: {
      lowerBound: { inputTokens: Number.MAX_SAFE_INTEGER, completionTokens: 1 },
      unrepresentable: ['combinedTokens'],
    },
  });
  expect(overflow).not.toHaveProperty('metering.exact.combinedTokens');
  expect(overflow).not.toHaveProperty('metering.lowerBound.combinedTokens');
});
