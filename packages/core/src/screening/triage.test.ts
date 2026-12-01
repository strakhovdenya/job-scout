import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  deriveRecordId,
  orderScreeningWork,
  prepareScreeningBasis,
  preScreenVacancy,
  screeningWorkItemSchema,
  type Result,
  type ScreeningWorkItem,
  type VacancyObservation,
} from '../index.ts';

const now = '2026-04-04T12:00:00.000Z';
const old = '2026-04-01T12:00:00.000Z';
const third = '2026-04-03T12:00:00.000Z';
const second = '2026-04-02T12:00:00.000Z';
const oneHour = '2026-04-04T13:00:00.000Z';
const justWithinUrgency = '2026-04-05T11:59:59.999Z';
const justOutsideUrgency = '2026-04-05T12:00:00.001Z';

function profile(): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/profile.json', import.meta.url),
      'utf8',
    ),
  );
}

function accepted<T>(result: Result<T>): T {
  expect(result.kind).toBe('ok');
  if (result.kind !== 'ok') {
    throw new Error('Expected an accepted triage boundary');
  }
  return result.value;
}

function triage(
  paragraphs: readonly string[],
  options: Partial<VacancyObservation['content']> = {},
) {
  const text = paragraphs.join('\n\n');
  const observation: VacancyObservation = {
    identity: {
      source: 'jobicy',
      externalId: '981001',
      recordId: deriveRecordId('jobicy', '981001'),
    },
    origin: {
      sourceName: 'Synthetic scope examples',
      listingUrl: null,
      attributionUrl: 'https://scope-fixtures.example/catalog',
      policyRevision: 'synthetic-v1',
      runId: '9d403d55-dd8d-4c54-aa70-00bdaa41b8e3',
    },
    observedAt: old,
    publishedAt: null,
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content: {
      title: 'Systems associate',
      employerName: 'Synthetic scope employer',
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
      ...options,
    },
  };
  return accepted(
    preScreenVacancy(
      accepted(prepareScreeningBasis(profile(), { observation, revision: 1 })),
    ),
  );
}

const countryClause =
  'Work is permitted only from France or Spain. No other work countries are allowed.';
const arrangementClause =
  'This role is onsite only. Remote and hybrid arrangements are unavailable.';
const employmentClause =
  'The only employment arrangement is freelance. Full-time, part-time and B2B contracts are unavailable.';
const accountingPrimary =
  'Your sole primary duties are preparing statutory accounts and reconciling general ledger accounts.';
const accountingSecondary =
  'You prepare tax returns and close monthly financial ledgers. This is exclusively an accounting role.';

it('requires exclusive typed contradiction and prioritizes independently proved hard conflict', () => {
  const cases = [
    {
      text: countryClause,
      constraintId: 'b-country',
      alternatives: {
        kind: 'eligible_work_country',
        allowed: ['DE', 'PL'],
        source: ['ES', 'FR'],
      },
    },
    {
      text: arrangementClause,
      constraintId: 'c-arrangement',
      alternatives: {
        kind: 'allowed_work_arrangement',
        allowed: ['hybrid', 'remote'],
        source: ['onsite'],
      },
    },
    {
      text: employmentClause,
      constraintId: 'a-employment',
      alternatives: {
        kind: 'allowed_employment_arrangement',
        allowed: ['contract_b2b', 'full_time'],
        source: ['freelance'],
      },
    },
  ];
  for (const { text, constraintId, alternatives } of cases) {
    const result = triage(['Develop React interfaces for libraries.', text]);
    expect(result).toMatchObject({
      kind: 'hard_conflict',
      decision: {
        outcome: 'skip',
        evidenceVerification: 'typed_hard_conflict',
        rationale: 'proved_hard_conflict',
        reasons: [],
        technical: [],
        languages: [],
        eligibility: [],
        hardConflict: {
          ruleVersion: 1,
          constraintId,
          exclusive: true,
          alternatives,
        },
      },
    });
    if (result.kind !== 'hard_conflict') {
      throw new Error('Expected a typed hard conflict');
    }
    const proofRefs = result.decision.hardConflict?.evidence;
    expect(proofRefs?.length).toBeGreaterThanOrEqual(1);
    expect(proofRefs?.length).toBeLessThanOrEqual(2);
    for (const span of proofRefs ?? []) {
      expect(span).toMatchObject({ field: 'description', segmentId: 'd-2' });
      expect(text).toContain(span.quote);
    }
  }
  expect(triage([accountingPrimary, accountingSecondary])).toMatchObject({
    kind: 'professional_out_of_scope',
    proof: { rule: 'accounting_duties', coverage: 'full_as_supplied' },
  });
  const dual = triage(
    [accountingPrimary, accountingSecondary, countryClause, employmentClause],
    { title: 'Accountant' },
  );
  expect(dual).toMatchObject({
    kind: 'hard_conflict',
    decision: {
      outcome: 'skip',
      hardConflict: { constraintId: 'a-employment' },
    },
  });
});

it.each([
  [countryClause, 'An exception permits work from Poland.'],
  [countryClause, 'An alternative route allows remote work from Germany.'],
  [arrangementClause, 'Qualified candidates may work fully remotely.'],
  [employmentClause, 'A full-time role can be arranged.'],
  ['Work is normally done onsite.', 'Other arrangements can be discussed.'],
  [
    'The employer is located in France.',
    'The permitted work countries are unspecified.',
  ],
  [
    'English C2 required. Ten years of Rust preferred.',
    'No specific work country is required.',
  ],
  ['Work is permitted only from the EU.', 'Eligibility details are unknown.'],
])(
  'keeps contradictory, incomplete or inapplicable exclusions reviewable (%s)',
  (first, second) => {
    const result = triage(['Build Node.js REST services.', first, second]);
    expect(['potentially_relevant', 'insufficient_evidence']).toContain(
      result.kind,
    );
  },
);

it.each([
  { workLocation: { kind: 'countries', values: ['FR'] } },
  { workLocation: { kind: 'countries', values: ['FR', 'ZZ'] } },
  { employmentTypes: ['Freelance'] },
  { employerCountry: { kind: 'stated', code: 'FR', field: 'employerCountry' } },
] satisfies Partial<VacancyObservation['content']>[])(
  'does not treat non-exhaustive normalized source facts as a typed proof (%j)',
  (facts) => {
    expect(triage(['Develop Node.js APIs.'], facts).kind).not.toBe(
      'hard_conflict',
    );
  },
);

it('recognizes both primary directions and additional directions with supporting duties', () => {
  const cases = [
    ['Develop React components for web forms.', 'frontend'],
    ['Build HTTP APIs in Node.js.', 'backend'],
    ['Develop Python ETL pipelines for data imports.', 'integration'],
  ];
  for (const [text, directionId] of cases) {
    if (!text || !directionId) {
      throw new Error('Incomplete relevance scenario');
    }
    const result = triage([text]);
    expect(result.kind).toBe('potentially_relevant');
    if (result.kind === 'potentially_relevant') {
      expect(result.proof.directionIds).toContain(directionId);
      expect(
        result.proof.evidence.some(
          ({ field, segmentId }) =>
            field === 'description' && segmentId === 'd-1',
        ),
      ).toBe(true);
    }
  }
  const mixed = triage(['Build React pages and Node.js API endpoints.']);
  expect(mixed.kind).toBe('potentially_relevant');
  if (mixed.kind === 'potentially_relevant') {
    expect(mixed.proof.directionIds).toContain('frontend');
    expect(mixed.proof.directionIds).toContain('backend');
  }
  for (const text of [
    'Map accounting integration requirements for the API team.',
    'Automate transportation data uploads with Python scripts.',
    'Maintain a mix of PHP and Node.js services.',
    'Build Python prototypes for AI research.',
    'Develop Java services and integrate them with browser applications.',
    'Maintain vendor systems and coordinate software migration.',
  ]) {
    expect(triage([text]).kind).not.toBe('professional_out_of_scope');
  }
});

it('requires two corroborating substantive positive duties and complete context for scope', () => {
  const result = triage([accountingPrimary, accountingSecondary], {
    title: 'Accountant',
  });
  if (result.kind !== 'professional_out_of_scope') {
    expect.unreachable('Expected professional proof');
    return;
  }
  expect(result.proof).toMatchObject({
    ruleVersion: 1,
    rule: 'accounting_duties',
    coverage: 'full_as_supplied',
    reason: 'affirmative_non_target_primary_duties',
  });
  expect(result.proof.duties).toHaveLength(
    new Set(
      result.proof.duties.map(({ field, segmentId, quote }) =>
        JSON.stringify([field, segmentId, quote]),
      ),
    ).size,
  );
  expect(result.proof.duties.length).toBeGreaterThanOrEqual(2);
  const singleDuty = 'Your sole primary duty is preparing statutory accounts.';
  expect(triage([singleDuty], { title: 'Senior Accountant' }).kind).not.toBe(
    'professional_out_of_scope',
  );
  expect(
    triage([
      accountingPrimary,
      accountingSecondary,
      'Alternatively build accounting APIs in Node.js.',
    ]).kind,
  ).not.toBe('professional_out_of_scope');
  const excerpt = [accountingPrimary, accountingSecondary].join('\n\n');
  expect(
    triage([excerpt], {
      description: {
        coverage: 'excerpt_only',
        format: 'text',
        text: excerpt,
        original: excerpt,
      },
    }).kind,
  ).not.toBe('professional_out_of_scope');
});

it('accepts distinct corroborating accounting duties in one complete paragraph', () => {
  const paragraph =
    'This is exclusively an accounting role. You prepare statutory accounts. You reconcile general ledger accounts.';
  const result = triage([paragraph], { title: 'Accountant' });
  expect(result.kind).toBe('professional_out_of_scope');
  if (result.kind === 'professional_out_of_scope') {
    expect(result.proof.rule).toBe('accounting_duties');
    const quotes = new Set(result.proof.duties.map(({ quote }) => quote));
    expect(quotes.size).toBeGreaterThanOrEqual(2);
    expect(
      Array.from(quotes).some((quote) => quote.includes('statutory accounts')),
    ).toBe(true);
    expect(
      Array.from(quotes).some((quote) =>
        quote.includes('general ledger accounts'),
      ),
    ).toBe(true);
    for (const { field, segmentId, quote } of result.proof.duties) {
      expect({ field, segmentId }).toEqual({
        field: 'description',
        segmentId: 'd-1',
      });
      expect(paragraph).toContain(quote);
    }
  }
});

function item(
  caseId: string,
  eligibleAt: string,
  options: Partial<ScreeningWorkItem> = {},
): ScreeningWorkItem {
  return {
    caseId,
    eligibleAt,
    dueAt: eligibleAt,
    expiresAt: null,
    relevance: 'insufficient_evidence',
    ...options,
  };
}

it('orders due work deterministically with first-slot fairness', () => {
  const relevance = 'potentially_relevant';
  const work = [
    item('fresh-relevant', now, { relevance, expiresAt: justOutsideUrgency }),
    item('old-a', old),
    item('urgent', third, { relevance, expiresAt: oneHour }),
    item('old-b', old),
    item('threshold', third, { relevance, expiresAt: justWithinUrgency }),
    item('steady-a', third, { relevance }),
    item('steady-b', third, { relevance }),
    item('old-c', second),
    item('old-d', second),
    item('late-eligible', oneHour, { dueAt: old }),
    item('future-due', old, { dueAt: oneHour }),
    item('old-expired', old, { expiresAt: second }),
    item('exact-expired', now, { expiresAt: now }),
  ];
  const expected = {
    ordered: [
      'old-a',
      'urgent',
      'threshold',
      'steady-a',
      'old-b',
      'steady-b',
      'fresh-relevant',
      'old-c',
      'old-d',
    ],
    notDue: ['future-due', 'late-eligible'],
    expired: ['exact-expired', 'old-expired'],
  };
  expect(orderScreeningWork(work, now)).toStrictEqual({
    kind: 'ok',
    value: expected,
  });
  expect(orderScreeningWork(work.toReversed(), now)).toStrictEqual({
    kind: 'ok',
    value: expected,
  });
  expect(orderScreeningWork(work.slice(0, 3), now)).toStrictEqual({
    kind: 'ok',
    value: {
      ordered: ['old-a', 'urgent', 'fresh-relevant'],
      notDue: [],
      expired: [],
    },
  });
});

it('checks due and age ties and rejects invalid time, repeated IDs and overlong queues', () => {
  const work = [
    item('a', second),
    item('b', second, { dueAt: old }),
    item('z', old, { dueAt: third }),
  ];
  expect(accepted(orderScreeningWork(work, now)).ordered).toEqual([
    'z',
    'a',
    'b',
  ]);
  const dueTie = [item('a', second), item('b', second, { dueAt: old })];
  expect(accepted(orderScreeningWork(dueTie, now)).ordered).toEqual(['b', 'a']);
  expect(screeningWorkItemSchema.safeParse(item('control', now)).success).toBe(
    true,
  );
  for (const items of [
    [item('invalid', '2026-02-31T12:00:00.000Z')],
    [item('same', old), item('same', now)],
    Array.from({ length: 61 }, (_, n) => item('case-' + String(n), old)),
  ]) {
    expect(orderScreeningWork(items, now)).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'invalid_work_order' },
    });
  }
  expect(orderScreeningWork([], '2026-04-04T12:00:00Z')).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'invalid_work_order' },
  });
});
