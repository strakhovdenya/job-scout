import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  validateScreeningDecisionV2,
  type EvidenceRef,
  type LanguageClaim,
  type ModelScreeningResultV2,
  type VacancyObservation,
} from '../index.ts';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function basisFor(
  text: string,
  facts: Partial<
    Pick<VacancyObservation['content'], 'requiredLanguages' | 'workLocation'>
  > = {},
) {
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
        ...facts,
      },
    },
  });
  if (basis.kind !== 'ok') {
    throw new Error('Expected synthetic screening basis');
  }
  return basis.value;
}

function descriptionRef(quote: string, segmentId = 'd-1'): EvidenceRef {
  return { field: 'description', segmentId, quote };
}

function frenchClaim(
  evidence: EvidenceRef,
  requirement: LanguageClaim['requirement'] = 'required',
): LanguageClaim {
  return {
    language: 'French',
    level: 'B2',
    wording: 'French B2',
    requirement,
    polarity: 'affirmed',
    evidence: [evidence],
  };
}

function uncertaintyWithLanguage(claim: LanguageClaim): ModelScreeningResultV2 {
  return {
    outcome: 'maybe',
    reasons: [
      {
        kind: 'uncertainty',
        directionId: null,
        summary: 'The vacancy leaves the engineering duties unclear.',
        evidence: claim.evidence,
      },
    ],
    languages: [claim],
    technical: [],
    eligibility: [],
  };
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

it.each([
  ['French B2 is not mandatory.', 'required'],
  ['French B2 is not preferred.', 'preferred'],
  ['German is required for translators, French B2 is optional.', 'required'],
] as const)(
  'omits the unsupported affirmative language claim for %s',
  (quote, requirement) => {
    const wire = uncertaintyWithLanguage(
      frenchClaim(descriptionRef(quote), requirement),
    );
    expect(validateScreeningDecisionV2(basisFor(quote), wire)).toMatchObject({
      kind: 'ok',
      value: { outcome: 'maybe', reasons: wire.reasons, languages: [] },
    });
  },
);

it('omits a description claim contradicted by the explicit normalized language fact', () => {
  const quote = 'French B2 is required for customer interviews.';
  const basis = basisFor(quote, {
    requiredLanguages: {
      kind: 'stated',
      text: 'French B2 is not required.',
      field: 'requiredLanguages',
    },
  });
  const wire = uncertaintyWithLanguage(frenchClaim(descriptionRef(quote)));
  expect(validateScreeningDecisionV2(basis, wire)).toMatchObject({
    kind: 'ok',
    value: { outcome: 'maybe', languages: [] },
  });
});

it.each([
  'French B2 is mandatory, so the role is unsuitable.',
  'The role requires French B2, which the candidate lacks.',
])('leaves a skip unresolved when its only reason asserts %s', (summary) => {
  const evidence = descriptionRef('French B2 is not required.');
  const wire: ModelScreeningResultV2 = {
    outcome: 'skip',
    reasons: [
      {
        kind: 'negative_relevance',
        directionId: null,
        summary,
        evidence: [evidence],
      },
    ],
    languages: [frenchClaim(evidence)],
    technical: [],
    eligibility: [],
  };
  expect(
    validateScreeningDecisionV2(basisFor(evidence.quote), wire),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'invalid_evidence_basis' },
  });
});

it('keeps independently supported reasons when a factual reason is removed', () => {
  const language = descriptionRef('French B2 is not required.');
  const duties = descriptionRef(
    'Refinish antique cabinets and repair damaged hinges.',
    'd-2',
  );
  const independentReason = {
    kind: 'negative_relevance',
    directionId: null,
    summary:
      'The cabinet repair duties fall outside the configured engineering directions.',
    evidence: [duties, language],
  } as const;
  const wire: ModelScreeningResultV2 = {
    outcome: 'skip',
    reasons: [
      {
        kind: 'negative_relevance',
        directionId: null,
        summary: 'French B2 is mandatory, so the role is unsuitable.',
        evidence: [language],
      },
      independentReason,
    ],
    languages: [frenchClaim(language)],
    technical: [],
    eligibility: [],
  };
  expect(
    validateScreeningDecisionV2(
      basisFor(language.quote + '\n\n' + duties.quote),
      wire,
    ),
  ).toMatchObject({
    kind: 'ok',
    value: { outcome: 'skip', reasons: [independentReason], languages: [] },
  });
});

it('leaves a skip unresolved when its sole work-location assertion contradicts the normalized fact', () => {
  const evidence = descriptionRef('Work is permitted from Poland.');
  const basis = basisFor(evidence.quote, {
    workLocation: { kind: 'countries', values: ['FR'] },
  });
  const wire: ModelScreeningResultV2 = {
    outcome: 'skip',
    reasons: [
      {
        kind: 'negative_relevance',
        directionId: null,
        summary: 'Work is permitted from Poland, so the role is unsuitable.',
        evidence: [evidence],
      },
    ],
    languages: [],
    technical: [],
    eligibility: [
      {
        kind: 'work_location',
        value: { kind: 'countries', values: ['PL'] },
        evidence: [evidence],
      },
    ],
  };
  expect(validateScreeningDecisionV2(basis, wire)).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'invalid_evidence_basis' },
  });
});
