import { readGroqResponse } from './screening-transport/groq-response.ts';
import { expect, it } from 'vitest';

it('withholds ambiguous outer counters while preserving unaffected token evidence', () => {
  const body = Buffer.from(
    '{"object":"chat.completion","model":"openai/gpt-oss-20b","choices":[],"usage":' +
      '{"prompt_tokens":5200,"pro\\u006dpt_tokens":20,"completion_tokens":300,"total_tokens":320}}',
  );
  const parsed = readGroqResponse({ status: 200, body, retryAfter: undefined });
  expect(parsed).toMatchObject({
    usage: null,
    metering: { kind: 'contradictory', exact: { completionTokens: 300 } },
  });
  expect(parsed).not.toHaveProperty('metering.exact.inputTokens');
  expect(parsed).not.toHaveProperty('metering.exact.combinedTokens');
});

it('does not trust either copy of an escaped duplicate usage envelope', () => {
  const body = Buffer.from(
    '{"object":"chat.completion","model":"openai/gpt-oss-20b","choices":[],' +
      '"usage":{"prompt_tokens":5200},"us\\u0061ge":{"prompt_tokens":20,"completion_tokens":300,"total_tokens":320}}',
  );
  expect(
    readGroqResponse({ status: 200, body, retryAfter: undefined }),
  ).toMatchObject({
    usage: null,
    metering: { kind: 'contradictory', exact: {}, lowerBound: {} },
  });
});
