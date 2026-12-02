import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  canonicalIngestionJson,
  deriveRecordId,
  modelScreeningResultSchema,
  prepareScreeningBasis,
  screeningDecisionSchema,
  screeningEvidenceRefSchema,
  validateScreeningDecision,
  type EvidenceRef,
  type ModelScreeningResultV1,
  type ReasonClaim,
  type RequirementClaim,
  type Result,
  type ScreeningDecisionV1,
  type VacancyObservation,
} from '../index.ts';

function ref(quote: string, segmentId = 'd-1'): EvidenceRef {
  return { field: 'description', segmentId, quote };
}

function accepted<T>(result: Result<T>): T {
  expect(result.kind).toBe('ok');
  if (result.kind !== 'ok') {
    throw new Error('Expected accepted evidence');
  }
  return result.value;
}

function basisFor(
  paragraphs: readonly string[],
  facts: Partial<VacancyObservation['content']> = {},
) {
  const profile: unknown = JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/profile.json', import.meta.url),
      'utf8',
    ),
  );
  const text = paragraphs.join('\n\n');
  const observation: VacancyObservation = {
    identity: {
      source: 'jobicy',
      externalId: '981201',
      recordId: deriveRecordId('jobicy', '981201'),
    },
    origin: {
      sourceName: 'Synthetic evidence examples',
      listingUrl: null,
      attributionUrl: 'https://evidence-fixtures.example/catalog',
      policyRevision: 'synthetic-1',
      runId: '0fe74730-4c12-4a7b-8b64-7e53cb493100',
    },
    observedAt: '2026-04-04T10:00:00.000Z',
    publishedAt: null,
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content: {
      title: 'Interface developer',
      employerName: 'Synthetic evidence employer',
      sourceEmployerKey: null,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: text,
        text,
      },
      workLocation: { kind: 'unknown' },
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
      ...facts,
    },
  };
  return accepted(prepareScreeningBasis(profile, { observation, revision: 1 }));
}

function reply(
  patch: Partial<ModelScreeningResultV1> = {},
): ModelScreeningResultV1 {
  return {
    outcome: 'maybe',
    reasons: [],
    technical: [],
    languages: [],
    eligibility: [],
    proposedConflict: null,
    ...patch,
  };
}

const frontendDuty = 'Develop React components for application forms.';
const supportedReason: ReasonClaim = {
  kind: 'positive_match',
  directionId: 'frontend',
  summary: 'The vacancy states matching React development duties.',
  evidence: [ref(frontendDuty)],
};
const preferredSql = 'SQL experience is preferred and is not required.';
const sqlClaim: RequirementClaim = {
  technology: 'SQL',
  role: 'qualification',
  requirement: 'preferred',
  polarity: 'affirmed',
  evidence: [ref(preferredSql, 'd-2')],
};

it('validates grounded outcomes and exact bounded evidence', () => {
  const basis = basisFor([frontendDuty, preferredSql]);
  const decision = accepted(
    validateScreeningDecision(
      basis,
      reply({
        outcome: 'worth_exploring',
        reasons: [supportedReason],
        technical: [
          sqlClaim,
          { ...sqlClaim, requirement: 'required' },
          { ...sqlClaim, role: 'responsibility' },
        ],
      }),
    ),
  );
  expect(decision).toMatchObject({
    contractVersion: 1,
    basis: basis.identity,
    outcome: 'worth_exploring',
    evidenceVerification: 'source_grounded_interpretation',
    rationale: 'supported_direction',
    reasons: [
      {
        kind: supportedReason.kind,
        directionId: supportedReason.directionId,
        evidence: supportedReason.evidence,
      },
    ],
    technical: [sqlClaim],
    hardConflict: null,
  });
  expect(decision.reasons[0]?.summary).toContain('frontend');
  const falsePositive = { ...supportedReason, directionId: 'unconfigured' };
  const unsupportedSkip = reply({
    outcome: 'skip',
    proposedConflict: {
      constraintId: 'b-country',
      evidence: [ref(frontendDuty)],
    },
  });
  for (const wire of [
    reply({ outcome: 'worth_exploring', reasons: [falsePositive] }),
    unsupportedSkip,
  ]) {
    expect(accepted(validateScreeningDecision(basis, wire))).toMatchObject({
      outcome: 'maybe',
      rationale: 'grounded_uncertainty',
      hardConflict: null,
      evidenceVerification: 'source_grounded_interpretation',
    });
  }
});

it('keeps technology qualifications distinct from context and rejects wrong polarity and fabricated evidence', () => {
  const basis = basisFor([
    frontendDuty,
    'React is mentioned in our support documentation.',
    'Experience with Node.js is required.',
    'This role does not require Java.',
  ]);
  const required: RequirementClaim = {
    technology: 'Node.js',
    role: 'qualification',
    polarity: 'affirmed',
    requirement: 'required',
    evidence: [ref('Experience with Node.js is required.', 'd-3')],
  };
  const negated: RequirementClaim = {
    technology: 'Java',
    role: 'qualification',
    polarity: 'negated',
    requirement: 'required',
    evidence: [ref('This role does not require Java.', 'd-4')],
  };
  const contextAsDuty = {
    ...required,
    technology: 'React',
    evidence: [ref('React is mentioned in our support documentation.', 'd-2')],
  };
  const fabricated = {
    ...required,
    evidence: [ref('Node.js certification is required.', 'd-3')],
  };
  const misplaced: RequirementClaim = {
    ...required,
    evidence: [
      {
        field: 'source_fact',
        segmentId: 'work-location',
        quote: 'Experience with Node.js is required.',
      },
    ],
  };
  expect(
    accepted(
      validateScreeningDecision(
        basis,
        reply({
          technical: [
            required,
            negated,
            { ...negated, polarity: 'affirmed' },
            contextAsDuty,
            fabricated,
            misplaced,
          ],
        }),
      ),
    ),
  ).toMatchObject({ technical: [required, negated] });
});

it('grounds language proficiency and eligibility against their own authoritative meanings', () => {
  const english = 'English B2 is required.';
  const german = 'German is preferred.';
  const location = 'Work is allowed from Germany and Poland.';
  const timezone = 'The collaboration window overlaps UTC+1.';
  const contractText = 'This position offers a full-time employment contract.';
  const employer = 'The employer is located in France.';
  const basis = basisFor(
    [frontendDuty, english, german, location, timezone, contractText, employer],
    {
      employerCountry: { kind: 'stated', code: 'FR', field: 'employerCountry' },
      postingLanguage: { kind: 'stated', code: 'de', field: 'postingLanguage' },
      workLocation: { kind: 'countries', values: ['DE', 'PL'] },
      timezones: { kind: 'offsets', hours: [1] },
      contractualEligibility: {
        kind: 'stated',
        text: contractText,
        field: 'contracts',
      },
    },
  );
  const englishClaim = {
    language: 'English',
    level: 'B2',
    requirement: 'required',
    polarity: 'affirmed',
    wording: english,
    evidence: [ref(english, 'd-2')],
  } as const;
  const germanClaim = {
    language: 'German',
    level: null,
    requirement: 'preferred',
    polarity: 'affirmed',
    wording: german,
    evidence: [ref(german, 'd-3')],
  } as const;
  const workClaim = {
    kind: 'work_location',
    value: { kind: 'countries', values: ['DE', 'PL'] },
    evidence: [ref(location, 'd-4')],
  } as const;
  const timezoneClaim = {
    kind: 'timezone',
    value: { kind: 'offsets', hours: [1] },
    evidence: [ref(timezone, 'd-5')],
  } as const;
  const contractClaim = {
    kind: 'contractual_eligibility',
    value: { kind: 'stated', text: contractText },
    evidence: [
      {
        field: 'source_fact',
        segmentId: 'contractual-eligibility',
        quote: contractText,
      },
    ],
  } as const;
  const decision = accepted(
    validateScreeningDecision(
      basis,
      reply({
        languages: [
          englishClaim,
          { ...englishClaim, level: 'C2' },
          germanClaim,
          { ...germanClaim, requirement: 'required' },
          {
            ...germanClaim,
            requirement: 'required',
            evidence: [
              {
                field: 'source_fact',
                segmentId: 'posting-language',
                quote: '"de"',
              },
            ],
          },
        ],
        eligibility: [
          workClaim,
          timezoneClaim,
          contractClaim,
          {
            ...workClaim,
            value: { kind: 'countries', values: ['FR'] },
            evidence: [ref(employer, 'd-7')],
          },
          { ...workClaim, evidence: [ref(timezone, 'd-5')] },
          {
            ...contractClaim,
            value: {
              kind: 'stated',
              text: 'Every applicant qualifies as a contractor.',
            },
          },
        ],
      }),
    ),
  );
  expect(decision.languages).toStrictEqual([englishClaim, germanClaim]);
  expect(decision.eligibility).toStrictEqual([
    workClaim,
    timezoneClaim,
    contractClaim,
  ]);
});

it('does not turn a genuine quote found with conflicting meaning into a verified claim', () => {
  const ambiguous =
    'A sample contract says “German is required.” The actual listing says “German is required” is not a condition.';
  const basis = basisFor([frontendDuty, ambiguous]);
  const claim = {
    language: 'German',
    level: null,
    requirement: 'required',
    polarity: 'affirmed',
    wording: 'German is required',
    evidence: [ref('German is required', 'd-2')],
  } as const;
  expect(
    accepted(validateScreeningDecision(basis, reply({ languages: [claim] }))),
  ).toMatchObject({
    outcome: 'maybe',
    languages: [],
  });
});

it('requires strict nested wire shapes and does not infer a verdict from malformed output', () => {
  const basis = basisFor([frontendDuty, preferredSql]);
  const valid = reply({ technical: [sqlClaim] });
  expect(modelScreeningResultSchema.safeParse(valid).success).toBe(true);
  const hostile: unknown[] = [
    { ...valid, outcome: 'professional_out_of_scope' },
    { ...valid, extra: true },
    {
      ...valid,
      proposedConflict: {
        constraintId: 'b-country',
        evidence: [ref(frontendDuty)],
      },
    },
    { ...valid, reasons: [{ ...supportedReason, directionId: null }] },
    { ...valid, reasons: [{ ...supportedReason, kind: 'uncertainty' }] },
    { ...valid, technical: [{ ...sqlClaim, role: 'requirement' }] },
    { ...valid, technical: [{ ...sqlClaim, evidence: [] }] },
    {
      ...valid,
      technical: [
        { ...sqlClaim, evidence: [{ ...ref(preferredSql), constructor: {} }] },
      ],
    },
    {
      ...valid,
      languages: [
        {
          language: 'English',
          level: null,
          wording: 'Unknown',
          requirement: 'required',
        },
      ],
    },
  ];
  for (const output of hostile) {
    expect(modelScreeningResultSchema.safeParse(output).success).toBe(false);
    expect(validateScreeningDecision(basis, output)).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'schema_violation' },
    });
  }
});

it.each([
  ['ASCII', 'x'.repeat(256)],
  ['astral', '🧪'.repeat(64)],
  ['combining', 'a\u0301'.repeat(85) + 'x'],
  ['quotation marks', '"'.repeat(256)],
])(
  'counts exact UTF-8 quote bytes without JSON escaping or NFC substitution (%s)',
  (_kind, quote) => {
    expect(new TextEncoder().encode(quote)).toHaveLength(256);
    expect(Array.from(quote).length).toBeLessThanOrEqual(256);
    expect(screeningEvidenceRefSchema.safeParse(ref(quote)).success).toBe(true);
    expect(screeningEvidenceRefSchema.safeParse(ref(quote + 'x')).success).toBe(
      false,
    );
    expect(
      screeningEvidenceRefSchema.safeParse(ref(quote + '\ud800')).success,
    ).toBe(false);
  },
);

it('enforces claim cardinality and distinct span cardinality while allowing evidence reuse', () => {
  const references = Array.from({ length: 13 }, (_, index) =>
    ref('React duty ' + String(index), 'd-' + String(index + 1)),
  );
  const claims = references.map((evidence) => ({
    ...sqlClaim,
    evidence: [evidence],
  }));
  const firstSix = Array.from({ length: 6 }, (_unused, index) => ({
    ...supportedReason,
    summary: 'Supported work example ' + String(index),
  }));
  const valid = reply({ reasons: firstSix, technical: claims.slice(1, 11) });
  expect(modelScreeningResultSchema.safeParse(valid).success).toBe(true);
  expect(
    modelScreeningResultSchema.safeParse(
      reply({ technical: claims.slice(0, 12) }),
    ).success,
  ).toBe(true);
  for (const invalid of [
    { ...valid, technical: claims.slice(1, 12) },
    { ...valid, reasons: [...firstSix, supportedReason], technical: [] },
    {
      ...valid,
      technical: [{ ...sqlClaim, evidence: references.slice(0, 3) }],
    },
    reply({ technical: claims }),
  ]) {
    expect(modelScreeningResultSchema.safeParse(invalid).success).toBe(false);
  }
});

it('bounds canonical decision bytes with escaped evidence and repeated substitutions', () => {
  const id = 'a'.repeat(64);
  const proofRef = ref('"'.repeat(164));
  const reasons = Array.from({ length: 6 }, (_unused, index) => ({
    kind: 'uncertainty' as const,
    directionId: null,
    summary: 'Unspecified requirement ' + String(index),
    evidence: [proofRef, ref('"'.repeat(162) + 'é')],
  }));
  const base: ScreeningDecisionV1 = {
    contractVersion: 1,
    basis: {
      recordId: id,
      revision: 1,
      significantHash: id,
      observationHash: id,
      profile: {
        schemaVersion: 1,
        profileRevision: 'synthetic-v1',
        sha256: id,
      },
      inputHash: id,
    },
    outcome: 'maybe',
    rationale: 'grounded_uncertainty',
    evidenceVerification: 'source_grounded_interpretation',
    hardConflict: null,
    reasons,
    technical: Array.from({ length: 8 }, (_unused, index) => ({
      ...sqlClaim,
      technology: 'SQL ' + String(index),
      evidence: [proofRef],
    })),
    languages: [],
    eligibility: [],
  };
  const fixed = new TextEncoder().encode(canonicalIngestionJson(base)).length;
  const increase = 10 * 1024 - fixed;
  const expanded = {
    ...base,
    reasons: base.reasons.map((reason, index) => {
      const bytes = Math.min(150, Math.max(increase - 150 * index, 0));
      const suffix = 'é'.repeat(Math.floor(bytes / 2)) + 'x'.repeat(bytes % 2);
      return { ...reason, summary: reason.summary + suffix };
    }),
  };
  const over = { ...expanded, basis: { ...expanded.basis, revision: 10 } };
  expect(
    new TextEncoder().encode(canonicalIngestionJson(expanded)),
  ).toHaveLength(10_240);
  expect(new TextEncoder().encode(canonicalIngestionJson(over))).toHaveLength(
    10_241,
  );
  expect(screeningDecisionSchema.safeParse(expanded).success).toBe(true);
  expect(screeningDecisionSchema.safeParse(over).success).toBe(false);
});
