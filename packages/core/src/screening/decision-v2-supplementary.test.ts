import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  validateScreeningDecisionV2,
  type EvidenceRef,
  type ModelScreeningResultV2,
} from '../index.ts';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function basisFor(text: string) {
  const { cases } = z
    .object({
      cases: z.tuple(
        [z.object({ vacancy: screeningVacancyInputSchema })],
        z.unknown(),
      ),
    })
    .parse(fixture('tuning.inputs.json'));
  const { observation, revision } = cases[0].vacancy;
  const basis = prepareScreeningBasis(fixture('profile.json'), {
    revision,
    observation: {
      ...observation,
      content: {
        ...observation.content,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: text,
          text,
        },
        requiredLanguages: { kind: 'unknown' },
      },
    },
  });
  if (basis.kind !== 'ok') {
    throw new Error('Expected synthetic screening basis');
  }
  return basis.value;
}

it('retains the specific model explanation with its verbatim evidence', () => {
  const quote = 'Refinish antique cabinets and repair damaged hinges.';
  const evidence: EvidenceRef[] = [
    { field: 'description', segmentId: 'd-1', quote },
  ];
  const reason = {
    kind: 'negative_relevance',
    directionId: null,
    summary:
      'Cabinet restoration is outside the configured engineering directions.',
    evidence,
  } as const;
  const wire: ModelScreeningResultV2 = {
    outcome: 'skip',
    reasons: [reason],
    languages: [],
    technical: [],
    eligibility: [],
  };
  expect(validateScreeningDecisionV2(basisFor(quote), wire)).toMatchObject({
    kind: 'ok',
    value: { outcome: 'skip', reasons: [reason] },
  });
});

it('retains a language requirement supported by the exact source statement', () => {
  const quote = 'French B2 is required for customer interviews.';
  const evidence: EvidenceRef[] = [
    { field: 'description', segmentId: 'd-1', quote },
  ];
  const language = {
    language: 'French',
    level: 'B2',
    wording: 'French B2',
    requirement: 'required',
    polarity: 'affirmed',
    evidence,
  } as const;
  const wire: ModelScreeningResultV2 = {
    outcome: 'maybe',
    reasons: [
      {
        kind: 'uncertainty',
        directionId: null,
        summary:
          'The vacancy states the French level and leaves the engineering duties unclear.',
        evidence,
      },
    ],
    languages: [language],
    technical: [],
    eligibility: [],
  };
  expect(validateScreeningDecisionV2(basisFor(quote), wire)).toMatchObject({
    kind: 'ok',
    value: { outcome: 'maybe', languages: [language] },
  });
});
