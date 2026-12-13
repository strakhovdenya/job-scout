import { readFileSync } from 'node:fs';
import {
  prepareRankingInputV1,
  screeningVacancyInputSchema,
} from '@job-scout/core';
import { expect, it } from 'vitest';
import { prepareGroqRankingAttemptV1 } from '../../index.ts';

it('reserves the full input cap and checks prompt framing separately from POST bytes', () => {
  const example: unknown = JSON.parse(
    readFileSync(
      new URL(
        '../../../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  if (
    !example ||
    typeof example !== 'object' ||
    !('profile' in example) ||
    !('vacancy' in example)
  ) {
    throw new Error('Expected the normative ranking fixture');
  }
  const prepared = prepareRankingInputV1(example.profile, {
    ...screeningVacancyInputSchema.parse(example.vacancy),
    datasetId: '4a04a71f-0c0c-49dd-aedd-8006ea89ace0',
    campaignId: 'ranking-input-bound',
    caseId: 'synthetic-backend',
  });
  if (prepared.kind !== 'ok') {
    throw new Error('Expected the normative ranking input');
  }
  const profile = { model: 'openai/gpt-oss-120b', maxCompletionTokens: 1_200 };
  // Prompt UTF-8 bytes: 2,041 instruction + 3,405 user + 308 schema + 512 framing.
  expect(
    prepareGroqRankingAttemptV1(prepared.value, {
      ...profile,
      maxInputTokens: 6_265,
    }),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'request_too_large' },
  });
  expect(
    prepareGroqRankingAttemptV1(prepared.value, {
      ...profile,
      maxInputTokens: 6_266,
    }),
  ).toMatchObject({
    kind: 'ok',
    value: {
      request: { bodyBytes: 6_239 },
      charge: {
        requests: 1,
        inputTokens: 6_266,
        completionTokens: 1_200,
        combinedTokens: 7_466,
      },
    },
  });
});
