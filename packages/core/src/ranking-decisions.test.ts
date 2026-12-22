import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { z } from 'zod';
import * as core from './index.ts';
import oracle from './test-fixtures/ranking-decisions/request.json' with { type: 'json' };
import example from './test-fixtures/ranking/example.json' with { type: 'json' };

const vacancy = {
  ...example.vacancy,
  datasetId: 'f53eb14d-6853-4725-9bb0-32115aa4fb5b',
  campaignId: 'synthetic-private-campaign',
  caseId: 'synthetic-private-case',
};

function prepare(
  subject: unknown = vacancy,
  profile: unknown = example.profile,
) {
  const project: unknown = Reflect.get(core, 'prepareRankingDecisionsInputV1');
  if (typeof project !== 'function') {
    throw new Error('Pending Core export prepareRankingDecisionsInputV1');
  }
  const result: unknown = Reflect.apply(project, undefined, [profile, subject]);
  return result;
}

function withDescription(text: string) {
  return {
    ...vacancy,
    observation: {
      ...vacancy.observation,
      content: {
        ...vacancy.observation.content,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: text,
          text,
        },
        application: {
          destination: {
            url: 'https://apply.example.invalid/private',
            kind: 'employer_ats',
          },
          applicationEmail: 'apply@example.invalid',
          generalContactEmail: 'general@example.invalid',
        },
      },
    },
  };
}

const projected = z.object({
  kind: z.literal('ok'),
  value: z.object({
    rankingInputText: z.string(),
    spanMap: z.array(z.unknown()),
  }),
});

it('projects one safe vacancy and binds its excerpt choices', () => {
  const input = JSON.stringify(oracle.input);
  const inputSha256 =
    '742bdf99849102b281f5d61ff242367b333ede63f76f4bb0082aa020ef18600a';
  expect(Buffer.byteLength(input)).toBe(3154);
  expect(createHash('sha256').update(input).digest('hex')).toBe(inputSha256);
  expect(prepare(vacancy)).toMatchObject({
    kind: 'ok',
    value: {
      schemaVersion: 'ranking-gemini-decisions-v1',
      rankingInputText: input,
      spanMap: [
        [1, 0, 48],
        [1, 49, 80],
      ],
      identity: {
        datasetId: vacancy.datasetId,
        campaignId: vacancy.campaignId,
        caseId: vacancy.caseId,
        revision: vacancy.revision,
        inputSha256,
        projectionVersion: 'ranking-decisions-input-v1',
      },
    },
  });

  // The emoji occupies two UTF-16 code units. A removed contact paragraph
  // leaves a gap in source segment IDs and does not become an excerpt choice.
  const description =
    'Keep 🧪 tests. SQL is preferred, not required.\n\n' +
    'Contact: inbox@example.invalid\n\nRemote work is unavailable during training.';
  const { rankingInputText: text, spanMap } = projected.parse(
    prepare(withDescription(description)),
  ).value;
  expect(text).toContain('SQL is preferred, not required.');
  expect(text).toContain('Remote work is unavailable during training.');
  expect(text).not.toMatch(
    /example\.invalid|https:\/\/apply|Warsaw|profileRefs/u,
  );
  expect(spanMap).toEqual([
    [1, 0, 14],
    [1, 15, 46],
    [2, 0, 43],
  ]);
});

it.each([1, 254])('admits %i safe description sentences', (count) => {
  const text = 'Build APIs. '.repeat(count).trim();
  const { spanMap } = projected.parse(prepare(withDescription(text))).value;
  expect(spanMap).toHaveLength(count);
  expect(spanMap[0]).toEqual([1, 0, 11]);
  expect(spanMap.at(-1)).toEqual([1, 12 * (count - 1), 12 * count - 1]);
});

it.each([
  ['only contact text', 'Contact: inbox@example.invalid'],
  ['255 safe sentences', 'Build APIs. '.repeat(255).trim()],
  [
    'unsafe credential in a material sentence',
    'Onboarding requires password: synthetic-inert-secret.',
  ],
])('defers before reservation for %s', (_case, description) => {
  expect(prepare(withDescription(description))).toMatchObject({
    kind: 'unresolved',
  });
});

it('sanitizes public URLs and emails in projected model text', () => {
  const result = projected.parse(
    prepare(
      withDescription(
        'Visit www.example.invalid or https://jobs.example.invalid/apply and write to private@example.invalid or @example.invalid.',
      ),
    ),
  ).value;
  expect(result.rankingInputText).toContain(
    'Visit [url] or [url] and write to [email] or [email].',
  );
  expect(result.rankingInputText).not.toContain('example.invalid');
});
