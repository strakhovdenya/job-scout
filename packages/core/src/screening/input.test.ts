import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  deriveRecordId,
  hashIngestionJson,
  canonicalIngestionJson,
  prepareScreeningBasis,
  preScreenVacancy,
  projectSignificantContent,
  screeningInputSchema,
  screeningVacancyInputSchema,
  validateScreeningDecision,
  vacancyObservationSchema,
  type Result,
  type ScreeningBasisV1,
  type VacancyObservation,
} from '../index.ts';

function data(file: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + file, import.meta.url),
      'utf8',
    ),
  );
}

function sourceObservation(): VacancyObservation {
  const cases: unknown = data('held-out.inputs.json');
  if (
    typeof cases !== 'object' ||
    cases === null ||
    !('cases' in cases) ||
    !Array.isArray(cases.cases)
  ) {
    throw new Error('Missing fixture cases');
  }
  const first: unknown = cases.cases[0];
  if (typeof first !== 'object' || first === null || !('vacancy' in first)) {
    throw new Error('Missing fixture vacancy');
  }
  const vacancy = first.vacancy;
  if (
    typeof vacancy !== 'object' ||
    vacancy === null ||
    !('observation' in vacancy)
  ) {
    throw new Error('Missing fixture observation');
  }
  return vacancyObservationSchema.parse(vacancy.observation);
}

function accepted<T>(result: Result<T>): T {
  expect(result.kind).toBe('ok');
  if (result.kind !== 'ok') {
    throw new Error('Expected accepted screening input');
  }
  return result.value;
}

function basisFor(
  content: VacancyObservation['content'],
  revision = 1,
): ScreeningBasisV1 {
  const observation = { ...sourceObservation(), content };
  return accepted(
    prepareScreeningBasis(data('profile.json'), { observation, revision }),
  );
}

function assertFrozen(value: unknown): void {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  expect(Object.isFrozen(value)).toBe(true);
  for (const child of Object.values(value)) {
    assertFrozen(child);
  }
}

it('rejects replaced authoritative facts and incomplete proof bases', () => {
  const observation = sourceObservation();
  observation.content.title = 'Vacancy';
  const text =
    'Work is permitted only from France. No other work countries are allowed.';
  const full = {
    coverage: 'full_as_supplied',
    format: 'text',
    original: text,
    text,
  } as const;
  const basis = basisFor({ ...observation.content, description: full });
  const excerpt = basisFor({
    ...observation.content,
    description: { ...full, coverage: 'excerpt_only' },
  });
  const missing = basisFor({
    ...observation.content,
    description: {
      coverage: 'missing',
      format: null,
      original: null,
      text: null,
    },
  });
  expect(basis.input.vacancy.coverage).toBe('full_as_supplied');
  expect(excerpt.input.vacancy.coverage).toBe('excerpt_only');
  expect(missing.input.vacancy.coverage).toBe('missing');
  expect(missing.input.vacancy.segments).toEqual([
    { field: 'title', segmentId: 'title', text: observation.content.title },
  ]);
  expect(preScreenVacancy(basis)).toMatchObject({
    kind: 'ok',
    value: { kind: 'hard_conflict' },
  });
  for (const incomplete of [excerpt, missing]) {
    expect(accepted(preScreenVacancy(incomplete)).kind).not.toBe(
      'hard_conflict',
    );
  }
  const counterfeit: ScreeningBasisV1 = {
    ...basis,
    input: {
      ...basis.input,
      vacancy: { ...basis.input.vacancy, facts: missing.input.vacancy.facts },
    },
  };
  expect(preScreenVacancy(counterfeit)).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'binding_mismatch' },
  });
  expect(preScreenVacancy({ ...basis })).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'binding_mismatch' },
  });
});

it('binds exact observations independently of significant content and detaches public views', () => {
  const observation = sourceObservation();
  const mutable = { observation, revision: 1 };
  const profile = data('profile.json');
  const prepared = accepted(prepareScreeningBasis(profile, mutable));
  const snapshot = structuredClone(prepared.input);
  const originalHash = hashIngestionJson(observation);
  expect(prepared.identity).toMatchObject({
    recordId: observation.identity.recordId,
    revision: 1,
    significantHash: hashIngestionJson(
      projectSignificantContent(observation.content),
    ),
    observationHash: originalHash,
    inputHash: hashIngestionJson(snapshot),
  });
  assertFrozen(prepared);
  mutable.observation.origin.sourceName = 'New synthetic provenance';
  const observedAgain = accepted(prepareScreeningBasis(profile, mutable));
  const revised = accepted(
    prepareScreeningBasis(profile, { ...mutable, revision: 2 }),
  );
  expect(prepared.input).toStrictEqual(snapshot);
  expect(prepared.identity.observationHash).toBe(originalHash);
  expect(observedAgain.identity.observationHash).toBe(
    hashIngestionJson(mutable.observation),
  );
  expect(observedAgain.identity.observationHash).not.toBe(originalHash);
  expect(observedAgain.identity.significantHash).toBe(
    prepared.identity.significantHash,
  );
  expect(observedAgain.identity.inputHash).toBe(prepared.identity.inputHash);
  expect(revised.identity).toStrictEqual({
    ...observedAgain.identity,
    revision: 2,
  });
  if (
    typeof profile !== 'object' ||
    profile === null ||
    !('profileRevision' in profile)
  ) {
    throw new Error('Missing synthetic profile revision');
  }
  profile.profileRevision = 'edited-identity';
  const forEditedProfile = accepted(prepareScreeningBasis(profile, mutable));
  expect(forEditedProfile.identity.profile.sha256).not.toBe(
    prepared.identity.profile.sha256,
  );
  expect(prepared.identity.profile.profileRevision).toBe('synthetic-v1');
});

it('binds a quote to the field and source paragraph even with the same phrase in another record', () => {
  const first = sourceObservation();
  const quote = 'Build web interfaces with TypeScript and React.';
  const ordinaryRef = { field: 'description', segmentId: 'd-1', quote };
  const claim = {
    outcome: 'worth_exploring',
    reasons: [
      {
        kind: 'positive_match',
        directionId: 'frontend',
        summary: 'Matching interface duties.',
        evidence: [ordinaryRef],
      },
    ],
    technical: [],
    languages: [],
    eligibility: [],
    proposedConflict: null,
  };
  const original = accepted(
    prepareScreeningBasis(data('profile.json'), {
      observation: first,
      revision: 1,
    }),
  );
  const shifted = 'Details are listed below.\n\n \n\n' + quote;
  const other: VacancyObservation = {
    ...first,
    identity: {
      source: 'jobicy',
      externalId: '971001',
      recordId: deriveRecordId('jobicy', '971001'),
    },
    content: {
      ...first.content,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: shifted,
        text: shifted,
      },
    },
  };
  const otherBasis = accepted(
    prepareScreeningBasis(data('profile.json'), {
      observation: other,
      revision: 1,
    }),
  );
  expect(
    otherBasis.input.vacancy.segments.map((segment) => segment.segmentId),
  ).toEqual(['title', 'd-1', 'd-3']);
  expect(accepted(validateScreeningDecision(original, claim)).outcome).toBe(
    'worth_exploring',
  );
  expect(accepted(validateScreeningDecision(otherBasis, claim)).outcome).toBe(
    'maybe',
  );
  const lifted: ScreeningBasisV1 = {
    ...otherBasis,
    identity: original.identity,
    input: original.input,
  };
  expect(validateScreeningDecision(lifted, claim)).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'binding_mismatch' },
  });
});

it.each([['ZZ'], ['DE', 'ZZ'], ['UK', 'DE']])(
  'retains a lexical observation but holds unsupported work-country sets',
  (...values) => {
    const observation = sourceObservation();
    observation.content.employerCountry = {
      kind: 'stated',
      code: 'XK',
      field: 'employerCountry',
    };
    observation.content.workLocation = { kind: 'countries', values };
    expect(vacancyObservationSchema.safeParse(observation).success).toBe(true);
    const prepared = accepted(
      prepareScreeningBasis(data('profile.json'), { observation, revision: 1 }),
    );
    expect(prepared.identity.observationHash).toBe(
      hashIngestionJson(observation),
    );
    expect(prepared.input.vacancy.facts).toStrictEqual([
      {
        kind: 'work_location',
        segmentId: 'work-location',
        value: { kind: 'unknown' },
      },
      { kind: 'timezone', segmentId: 'timezone', value: { kind: 'unknown' } },
      {
        kind: 'required_languages',
        segmentId: 'required-languages',
        value: { kind: 'unknown' },
      },
      {
        kind: 'contractual_eligibility',
        segmentId: 'contractual-eligibility',
        value: { kind: 'unknown' },
      },
      { kind: 'employment_types', segmentId: 'employment-types', value: null },
      {
        kind: 'employer_country',
        segmentId: 'employer-country',
        value: { kind: 'unknown' },
      },
      {
        kind: 'posting_language',
        segmentId: 'posting-language',
        value: { kind: 'unknown' },
      },
    ]);
    expect(accepted(preScreenVacancy(prepared)).kind).not.toBe('hard_conflict');
  },
);

it('projects only model-safe text and retains evidence tiers and explicit unknown commute', () => {
  const observation = sourceObservation();
  const pureText =
    'Develop React components.\n\nContact: hello@careers.example\n\nHybrid work may be available by agreement.';
  const content = {
    ...observation.content,
    description: {
      coverage: 'full_as_supplied',
      format: 'html',
      original: '<p>Develop React components.</p>',
      text: pureText,
    } as const,
    workLocation: {
      kind: 'wording',
      text: 'Hybrid work may be available by agreement.',
    } as const,
  };
  const prepared = basisFor(content);
  expect(prepared.input.vacancy.segments).toContainEqual({
    field: 'description',
    segmentId: 'd-3',
    text: 'Hybrid work may be available by agreement.',
  });
  const modelText = canonicalIngestionJson(prepared.input);
  for (const value of [
    'hello@careers.example',
    '<p>',
    'Synthetic locality',
    content.employerName,
    '2020-03',
  ]) {
    expect(modelText).not.toContain(value);
  }
  expect(prepared.input.profile.work.hybridEligible).toBeNull();
  expect(prepared.input.profile.experience.map((entry) => entry.tier)).toEqual(
    expect.arrayContaining([
      'commercial_production',
      'portfolio',
      'independent',
      'training',
    ]),
  );
  expect(
    screeningInputSchema.safeParse({
      ...prepared.input,
      vacancy: { ...prepared.input.vacancy, unauthorized: true },
    }).success,
  ).toBe(false);
  const withLink =
    'Use the API at https://tasks.example for all substantive duties.';
  const sanitizedBasis = prepareScreeningBasis(data('profile.json'), {
    observation: {
      ...observation,
      content: {
        ...content,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          text: withLink,
          original: withLink,
        },
      },
    },
    revision: 1,
  });
  expect(sanitizedBasis.kind).toBe('ok');
  if (sanitizedBasis.kind === 'ok') {
    expect(sanitizedBasis.value.input.vacancy.segments[1]?.text).toBe(
      'Use the API at [url] for all substantive duties.',
    );
  }
  const dangerous = 'Use the API <script>alert(1)</script> for duties.';
  expect(
    prepareScreeningBasis(data('profile.json'), {
      observation: {
        ...observation,
        content: {
          ...content,
          description: {
            coverage: 'full_as_supplied',
            format: 'text',
            text: dangerous,
            original: dangerous,
          },
        },
      },
      revision: 1,
    }),
  ).toMatchObject({ kind: 'unresolved', problem: { code: 'unsafe_input' } });
});

it('accepts current normalized observation and rejects malformed or unsafe revisions', () => {
  const observation = sourceObservation();
  expect(
    screeningVacancyInputSchema.safeParse({ observation, revision: 1 }).success,
  ).toBe(true);
  for (const revision of [
    0,
    -1,
    0.9,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
  ]) {
    expect(
      screeningVacancyInputSchema.safeParse({ observation, revision }).success,
    ).toBe(false);
  }
  expect(
    screeningVacancyInputSchema.safeParse({
      observation,
      revision: 1,
      injected: 'marker',
    }).success,
  ).toBe(false);
  expect(
    screeningVacancyInputSchema.safeParse({
      observation: {
        ...observation,
        identity: { ...observation.identity, recordId: '0'.repeat(64) },
      },
      revision: 1,
    }).success,
  ).toBe(false);
});

it('preserves the original description limits and bounds the number of observable paragraphs', () => {
  const observation = sourceObservation();
  const text = 'é'.repeat(32_768);
  const description = {
    coverage: 'full_as_supplied',
    format: 'text',
    original: text,
    text,
  } as const;
  expect(new TextEncoder().encode(text)).toHaveLength(65_536);
  expect(
    screeningVacancyInputSchema.safeParse({
      observation: {
        ...observation,
        content: { ...observation.content, description },
      },
      revision: 1,
    }).success,
  ).toBe(true);
  expect(
    screeningVacancyInputSchema.safeParse({
      observation: {
        ...observation,
        content: {
          ...observation.content,
          description: { ...description, text: text + 'x' },
        },
      },
      revision: 1,
    }).success,
  ).toBe(false);
  const paragraphs = Array.from(
    { length: 256 },
    (_unused, index) => 'Synthetic context paragraph ' + String(index),
  );
  const all = paragraphs.join('\n\n');
  const atLimit = basisFor({
    ...observation.content,
    description: { ...description, original: all, text: all },
  });
  expect(atLimit.input.vacancy.segments).toHaveLength(257);
  expect(atLimit.input.vacancy.segments.at(-1)?.segmentId).toBe('d-256');
  const over = all + '\n\n' + 'Extra material paragraph';
  expect(
    prepareScreeningBasis(data('profile.json'), {
      observation: {
        ...observation,
        content: {
          ...observation.content,
          description: { ...description, original: over, text: over },
        },
      },
      revision: 1,
    }),
  ).toMatchObject({ kind: 'unresolved' });
});

it('sanitizes public URLs and email tokens while preserving unsafe input guards', () => {
  const observation = sourceObservation();
  const buildWithDescription = (text: string) =>
    prepareScreeningBasis(data('profile.json'), {
      observation: {
        ...observation,
        content: {
          ...observation.content,
          description: {
            coverage: 'full_as_supplied',
            format: 'text',
            text,
            original: text,
          },
        },
      },
      revision: 1,
    });

  const mixed = [
    'Explore docs at https://example.com/careers and http://example.org/docs?a=1. Also visit www.example.net/jobs for details.',
    'Email: jobs@example.com',
    'Send portfolio questions to jobs@example.com or tag @example.com in the note.',
  ].join('\n\n');

  const sanitized = buildWithDescription(mixed);
  expect(sanitized.kind).toBe('ok');
  if (sanitized.kind === 'ok') {
    expect(sanitized.value.input.vacancy.segments).toEqual([
      {
        field: 'title',
        segmentId: 'title',
        text: observation.content.title,
      },
      {
        field: 'description',
        segmentId: 'd-1',
        text: 'Explore docs at [url] and [url]. Also visit [url] for details.',
      },
      {
        field: 'description',
        segmentId: 'd-3',
        text: 'Send portfolio questions to [email] or tag [email] in the note.',
      },
    ]);
  }

  for (const unsafeText of [
    'Call us at +49 30 1234 5678 for details.',
    'Build tools with <script>alert(1)</script> safely.',
  ]) {
    expect(buildWithDescription(unsafeText), unsafeText).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'unsafe_input' },
    });
  }
});
