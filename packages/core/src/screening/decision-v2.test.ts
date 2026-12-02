import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  deriveRecordId,
  modelScreeningResultSchema,
  modelScreeningResultV2Schema,
  prepareScreeningBasis,
  screeningDecisionSchema,
  screeningDecisionV2Schema,
  validateScreeningDecisionV2,
  type EvidenceRef,
  type ModelScreeningResultV2,
  type Result,
  type VacancyObservation,
} from '../index.ts';

const profile: unknown = JSON.parse(
  readFileSync(
    new URL('../../../../fixtures/screening/profile.json', import.meta.url),
    'utf8',
  ),
);

function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Expected accepted result: ' + result.problem.code);
  }
  return result.value;
}

function basisFor(
  description: string,
  workLocation: VacancyObservation['content']['workLocation'] = {
    kind: 'unknown',
  },
) {
  return accepted(
    prepareScreeningBasis(profile, {
      revision: 1,
      observation: {
        identity: {
          source: 'jobicy',
          externalId: '981201',
          recordId: deriveRecordId('jobicy', '981201'),
        },
        origin: {
          sourceName: 'Synthetic evidence catalog',
          listingUrl: null,
          attributionUrl: 'https://a2-evidence.example/catalog',
          policyRevision: 'synthetic-1',
          runId: '0fe74730-4c12-4a7b-8b64-7e53cb493100',
        },
        observedAt: '2026-04-04T10:00:00.000Z',
        publishedAt: null,
        sourceUpdatedAt: null,
        expiresAt: null,
        diagnostics: [],
        content: {
          title: 'Synthetic job opening',
          employerName: 'Synthetic evidence employer',
          sourceEmployerKey: null,
          description: {
            coverage: 'full_as_supplied',
            format: 'text',
            original: description,
            text: description,
          },
          workLocation,
          timezones: { kind: 'unknown' },
          employerCountry: { kind: 'unknown' },
          postingLanguage: { kind: 'unknown' },
          requiredLanguages: { kind: 'unknown' },
          contractualEligibility: { kind: 'unknown' },
          employmentTypes: null,
          seniority: null,
          locationText: null,
          application: {
            destination: null,
            applicationEmail: null,
            generalContactEmail: null,
          },
        },
      },
    }),
  );
}

function ref(quote: string, segmentId = 'd-1'): EvidenceRef {
  return { field: 'description', segmentId, quote };
}

type Reason = ModelScreeningResultV2['reasons'][number];

function reply(
  outcome: ModelScreeningResultV2['outcome'],
  reason: Reason,
): ModelScreeningResultV2 {
  return {
    outcome,
    reasons: [reason],
    technical: [],
    languages: [],
    eligibility: [],
  };
}

const repairDuty = 'Refinish timber furniture and replace broken upholstery.';
const negative: Reason = {
  kind: 'negative_relevance',
  directionId: null,
  summary:
    'The work is furniture repair, outside the active engineering directions.',
  evidence: [ref(repairDuty)],
};
const negativeReply = reply('skip', negative);

it('accepts all three model verdicts with grounded evidence', () => {
  const cases = [
    negativeReply,
    reply('maybe', {
      kind: 'uncertainty',
      directionId: null,
      summary: 'The vacancy leaves the engineering responsibilities undecided.',
      evidence: [
        ref(
          'The assignment may involve writing migration scripts or documenting the existing process.',
        ),
      ],
    }),
    reply('worth_exploring', {
      kind: 'positive_match',
      directionId: 'integration',
      summary:
        'The data mapping duties can build on independent data transformation experience.',
      evidence: [
        ref(
          'Map partner feeds to account records and reconcile rejected customer entries.',
        ),
      ],
    }),
  ];
  for (const model of cases) {
    const reason = model.reasons[0];
    const evidence = reason?.evidence[0];
    if (!reason || !evidence) {
      throw new Error('Missing fixture evidence');
    }
    const basis = basisFor(evidence.quote);
    expect(modelScreeningResultV2Schema.safeParse(model).success).toBe(true);
    const decision = accepted(validateScreeningDecisionV2(basis, model));
    expect(decision).toMatchObject({
      contractVersion: 2,
      basis: basis.identity,
      outcome: model.outcome,
      reasons: [
        {
          kind: reason.kind,
          directionId: reason.directionId,
          evidence: [evidence],
        },
      ],
    });
    expect(screeningDecisionV2Schema.safeParse(decision).success).toBe(true);
    expect(screeningDecisionSchema.safeParse(decision).success).toBe(false);
  }
});

it('rejects a copied basis, fabricated spans and unsupported or unsafe skips', () => {
  const basis = basisFor(
    repairDuty + '\n\nDust is collected with a vacuum extractor.',
  );
  const invalid = [
    { ...negativeReply, reasons: [] },
    { ...negativeReply, reasons: [{ ...negative, kind: 'uncertainty' }] },
    {
      ...negativeReply,
      reasons: [{ ...negative, directionId: 'inactive-direction' }],
    },
    {
      ...negativeReply,
      reasons: [{ ...negative, evidence: [ref(repairDuty, 'd-2')] }],
    },
    {
      ...negativeReply,
      reasons: [
        { ...negative, evidence: [{ ...ref(repairDuty), field: 'title' }] },
      ],
    },
    {
      ...negativeReply,
      reasons: [{ ...negative, evidence: [ref('Replace bathroom fittings.')] }],
    },
    {
      ...negativeReply,
      reasons: [{ ...negative, summary: 'Repair\u202e furniture.' }],
    },
    { ...negativeReply, toolCalls: [{ name: 'read-local-file' }] },
  ];
  for (const response of invalid) {
    const result = validateScreeningDecisionV2(basis, response);
    expect(result.kind).toBe('unresolved');
    expect(result).not.toHaveProperty('value');
    if (result.kind === 'unresolved') {
      expect(result.problem.code).toBeTruthy();
    }
  }
  expect(
    validateScreeningDecisionV2({ ...basis }, negativeReply),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'binding_mismatch' },
  });
  const historicalWire = {
    ...negativeReply,
    reasons: [],
    proposedConflict: null,
  };
  expect(modelScreeningResultSchema.safeParse(historicalWire).success).toBe(
    true,
  );
  expect(modelScreeningResultV2Schema.safeParse(historicalWire).success).toBe(
    false,
  );
});

it('keeps reliable typed country facts and preserves unknown language and eligibility', () => {
  const countrySentence = 'Work is permitted from France.';
  const location = { kind: 'countries', values: ['FR'] } as const;
  const countryBasis = basisFor(countrySentence, {
    kind: 'countries',
    values: ['FR'],
  });
  const uncertainty = reply('maybe', {
    kind: 'uncertainty',
    directionId: null,
    summary:
      'Work from France is stated and candidate authorization remains unknown.',
    evidence: [ref(countrySentence)],
  });
  const countryClaim = {
    kind: 'work_location',
    value: location,
    evidence: [ref(countrySentence)],
  } as const;
  const checked = accepted(
    validateScreeningDecisionV2(countryBasis, {
      ...uncertainty,
      eligibility: [
        countryClaim,
        { ...countryClaim, value: { kind: 'countries', values: ['PL'] } },
      ],
    }),
  );
  expect(checked).toMatchObject({
    outcome: 'maybe',
    eligibility: [countryClaim],
  });

  const text =
    'Assignment details will be discussed after an introductory meeting.';
  const unclear = basisFor(text);
  const claims = {
    ...reply('maybe', {
      kind: 'uncertainty',
      directionId: null,
      summary: 'The source omits work location and language requirements.',
      evidence: [ref(text)],
    }),
    languages: [
      {
        language: 'German',
        level: 'C1',
        wording: 'German C1',
        polarity: 'affirmed',
        requirement: 'required',
        evidence: [ref(text)],
      },
    ],
    eligibility: [{ ...countryClaim, evidence: [ref(text)] }],
  };
  expect(accepted(validateScreeningDecisionV2(unclear, claims))).toMatchObject({
    outcome: 'maybe',
    languages: [],
    eligibility: [],
  });
});

it('retains the evidence limits and counts quote bytes in UTF-8', () => {
  const atLimit = 'é'.repeat(128);
  const withEvidence = (evidence: readonly EvidenceRef[]) =>
    reply('skip', { ...negative, evidence });
  expect(
    modelScreeningResultV2Schema.safeParse(withEvidence([ref(atLimit)]))
      .success,
  ).toBe(true);
  expect(
    modelScreeningResultV2Schema.safeParse(withEvidence([ref(atLimit + 'é')]))
      .success,
  ).toBe(false);
  expect(
    modelScreeningResultV2Schema.safeParse(
      withEvidence([ref('One.'), ref('Two.')]),
    ).success,
  ).toBe(true);
  expect(
    modelScreeningResultV2Schema.safeParse(
      withEvidence([ref('One.'), ref('Two.'), ref('Three.')]),
    ).success,
  ).toBe(false);

  const reasons = Array.from({ length: 6 }, (_, index) => ({
    ...negative,
    evidence: [ref(`First sentence ${index}`), ref(`Second sentence ${index}`)],
  }));
  const limited = { ...negativeReply, reasons };
  expect(modelScreeningResultV2Schema.safeParse(limited).success).toBe(true);
  expect(
    modelScreeningResultV2Schema.safeParse({
      ...limited,
      reasons: [...reasons, negative],
    }).success,
  ).toBe(false);
  const technical = {
    technology: 'SQL',
    role: 'qualification',
    requirement: 'preferred',
    polarity: 'affirmed',
    evidence: [ref('SQL is preferred.')],
  };
  expect(
    modelScreeningResultV2Schema.safeParse({
      ...limited,
      technical: [technical],
    }).success,
  ).toBe(false);
});

it('retains the combined claim and accepted decision size limits', () => {
  const first = 'é'.repeat(128);
  const second = 'ö'.repeat(128);
  const evidence = [ref(first), ref(second, 'd-2')];
  const model = reply('skip', { ...negative, evidence });
  const baseline = accepted(
    validateScreeningDecisionV2(basisFor(repairDuty), negativeReply),
  );
  const makeTechnical = (count: number): ModelScreeningResultV2['technical'] =>
    Array.from({ length: count }, (_, index) => ({
      technology: `Synthetic operation ${index}`,
      role: 'context',
      polarity: 'affirmed',
      requirement: 'unspecified',
      evidence,
    }));

  const within = { ...model, technical: makeTechnical(15) };
  const over = { ...model, technical: makeTechnical(16) };
  expect(modelScreeningResultV2Schema.safeParse(within).success).toBe(true);
  expect(modelScreeningResultV2Schema.safeParse(over).success).toBe(false);
  const enlarged = {
    ...baseline,
    reasons: Array.from({ length: 6 }, (_, index) => ({
      ...negative,
      summary: `Synthetic reason ${index} ${'x'.repeat(150)}`,
      evidence,
    })),
    technical: makeTechnical(10),
  };
  const { outcome, reasons, technical, eligibility, languages } = enlarged;
  expect(
    modelScreeningResultV2Schema.safeParse({
      outcome,
      reasons,
      technical,
      eligibility,
      languages,
    }).success,
  ).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(enlarged))).toBeGreaterThan(
    10 * 1024,
  );
  expect(screeningDecisionV2Schema.safeParse(baseline).success).toBe(true);
  expect(screeningDecisionV2Schema.safeParse(enlarged).success).toBe(false);
});
