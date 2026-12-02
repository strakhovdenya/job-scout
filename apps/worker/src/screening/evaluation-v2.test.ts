import { readFileSync } from 'node:fs';
import * as agent from '@job-scout/agent';
import {
  candidateProfileSchema,
  freezeScreeningData,
  prepareScreeningBasis,
  preScreenVacancy,
  type LanguageClaim,
  type RequirementClaim,
  type Result,
} from '@job-scout/core';
import { afterEach, expect, it, vi } from 'vitest';
import {
  evaluationAdjudicationSchema,
  evaluationInputsSchema,
  evaluationLabelsSchema,
  type DecisionLabel,
  type EvaluationAdjudicationV1,
  type EvaluationLabelsV1,
} from './evaluate.ts';
import {
  executeScreeningEvaluationV2,
  scoreScreeningEvaluationV2,
} from './evaluation-v2.ts';
import { inputs, scripts } from './test-fixtures/a2/inputs.ts';

function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Expected evaluation result: ' + result.problem.code);
  }
  return result.value;
}

const profile = candidateProfileSchema.parse(
  JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/profile.json', import.meta.url),
      'utf8',
    ),
  ),
);

afterEach(() => {
  vi.restoreAllMocks();
});

const sqlPreference: RequirementClaim = {
  technology: 'SQL',
  role: 'qualification',
  requirement: 'preferred',
  polarity: 'affirmed',
  evidence: [
    {
      field: 'description',
      segmentId: 'd-1',
      quote: 'SQL experience is preferred.',
    },
  ],
};
const nodeDuty: RequirementClaim = {
  technology: 'Node.js',
  role: 'responsibility',
  requirement: 'unspecified',
  polarity: 'affirmed',
  evidence: [
    {
      field: 'description',
      segmentId: 'd-1',
      quote: 'Build Node.js services for stock reconciliation.',
    },
  ],
};
const unsupportedLanguage: LanguageClaim = {
  language: 'German',
  level: 'C1',
  wording: 'German C1',
  polarity: 'affirmed',
  requirement: 'required',
  evidence: [
    {
      field: 'description',
      segmentId: 'd-1',
      quote: 'Respond to sales enquiries.',
    },
  ],
};

const references: readonly DecisionLabel[] = [
  {
    kind: 'decision',
    caseId: 'data-mapping',
    outcome: 'worth_exploring',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: true,
    technical: [{ id: 'sql-preference', reference: sqlPreference }],
  },
  {
    kind: 'decision',
    caseId: 'sales-support',
    outcome: 'skip',
    critical: true,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
  {
    kind: 'decision',
    caseId: 'repair-support',
    outcome: 'maybe',
    critical: true,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
  {
    kind: 'decision',
    caseId: 'glass-fitting',
    outcome: 'maybe',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
  {
    kind: 'decision',
    caseId: 'api-maintenance',
    outcome: 'worth_exploring',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
  {
    kind: 'decision',
    caseId: 'late-start',
    outcome: 'worth_exploring',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: true,
    technical: [{ id: 'node-duty', reference: nodeDuty }],
  },
  {
    kind: 'decision',
    caseId: 'file-transform',
    outcome: 'maybe',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
  {
    kind: 'decision',
    caseId: 'cargo-driving',
    outcome: 'skip',
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
  },
];

function referenceDocuments(): [EvaluationLabelsV1, EvaluationAdjudicationV1] {
  const header = {
    schemaVersion: 1,
    cohort: 'tuning',
    revision: 'synthetic-a2-operational',
  } as const;
  const labels = freezeScreeningData(
    evaluationLabelsSchema.parse({ ...header, cases: references }),
  );
  const cases: EvaluationAdjudicationV1['cases'] = references.map(
    ({ caseId }) => ({
      caseId,
      claims:
        caseId === 'data-mapping'
          ? [
              {
                actual: sqlPreference,
                verdict: 'correct',
                annotationId: 'sql-preference',
              },
            ]
          : [],
      languageClaims:
        caseId === 'sales-support'
          ? [{ actual: unsupportedLanguage, verdict: 'fabricated' }]
          : [],
      eligibilityClaims: [],
    }),
  );
  return [
    labels,
    freezeScreeningData(
      evaluationAdjudicationSchema.parse({ ...header, cases }),
    ),
  ];
}

it('keeps raw final and practical filtering counts separate', async () => {
  const driving = inputs.cases.find(({ caseId }) => caseId === 'cargo-driving');
  if (!driving) {
    throw new Error('Missing driving observation');
  }
  const basis = accepted(prepareScreeningBasis(profile, driving.vacancy));
  expect(accepted(preScreenVacancy(basis)).kind).toBe(
    'professional_out_of_scope',
  );

  const dispatch = vi.spyOn(agent, 'runScriptedScreeningV2');
  const run = accepted(
    await executeScreeningEvaluationV2(
      profile,
      evaluationInputsSchema.parse(inputs),
      scripts,
      {
        signal: new AbortController().signal,
        monotonicNow: () => 0,
        executionDeadlineMs: 20000,
        finalizationDeadlineMs: 20250,
      },
    ),
  );
  expect(run.schemaVersion).toBe(2);
  expect(dispatch).toHaveBeenCalledTimes(7);
  expect(dispatch.mock.calls[0]?.[0].basis.identity.recordId).toBe(
    driving.vacancy.observation.identity.recordId,
  );

  const observed = run.cases.map(
    (row) =>
      [
        row.caseId,
        row.kind,
        row.telemetry?.modelCalls ?? 0,
        row.telemetry?.scriptStarts ?? 0,
        row.telemetry?.rawOutcome ?? null,
        row.telemetry?.completion ?? null,
        row.kind === 'decision' ? row.decision.outcome : null,
      ] as const,
  );
  const expected = [
    [
      'data-mapping',
      'decision',
      1,
      1,
      'worth_exploring',
      'schema_valid',
      'worth_exploring',
    ],
    ['sales-support', 'decision', 1, 1, 'maybe', 'schema_valid', 'maybe'],
    ['repair-support', 'decision', 1, 1, 'skip', 'schema_valid', 'skip'],
    ['glass-fitting', 'failed', 1, 1, 'skip', 'schema_valid', null],
    ['api-maintenance', 'failed', 1, 1, null, 'none', null],
    ['late-start', 'deferred', 0, 0, null, null, null],
    ['file-transform', 'failed', 1, 1, null, 'schema_invalid', null],
    ['cargo-driving', 'decision', 1, 1, 'skip', 'schema_valid', 'skip'],
  ] as const;
  expect(observed).toHaveLength(expected.length);
  expect(
    Object.fromEntries(observed.map(([caseId, ...trace]) => [caseId, trace])),
  ).toEqual(
    Object.fromEntries(expected.map(([caseId, ...trace]) => [caseId, trace])),
  );
  for (const row of run.cases) {
    if (row.kind === 'decision') {
      expect(row.decision.contractVersion).toBe(2);
      expect(row.decision.reasons.length).toBeGreaterThan(0);
    }
  }

  const [labels, adjudication] = referenceDocuments();
  const report = accepted(
    scoreScreeningEvaluationV2(run, labels, adjudication),
  );
  expect(report).toMatchObject({
    schemaVersion: 2,
    screeningContractVersion: 2,
    complete: false,
    counts: {
      validCases: 8,
      acceptedDecisions: 4,
      modelCalls: 7,
      scriptStarts: 7,
      acceptedSkips: 2,
      suggestedInspection: 2,
      referenceRelevantRecommended: 1,
      referenceIrrelevantMaybe: 1,
      unresolved: 4,
      criticalFalseSkips: 1,
      deferred: 1,
      failed: 3,
    },
    criticalLanguageEligibility: {
      raw: { inventedLanguage: 1, unadjudicatedLanguage: 0 },
      accepted: { inventedLanguage: 0, unadjudicatedLanguage: 0 },
    },
    metrics: {
      rawFalseSkip: { numerator: 2, denominator: 5, value: 2 / 5 },
      rawFalseSkipUpperBound: { numerator: 4, denominator: 5, value: 4 / 5 },
      finalFalseSkip: { numerator: 1, denominator: 6, value: 1 / 6 },
      completedResponseSchemaValidity: {
        numerator: 5,
        denominator: 6,
        value: 5 / 6,
      },
      technicalRecognition: { numerator: 1, denominator: 2, value: 1 / 2 },
      completionCoverage: { numerator: 4, denominator: 8, value: 4 / 8 },
    },
    matrix: {
      worth_exploring: { worth_exploring: 1, failed: 1, deferred: 1 },
      maybe: { skip: 1, failed: 2 },
      skip: { maybe: 1, skip: 1 },
    },
  });

  const alternate: EvaluationAdjudicationV1 = {
    ...adjudication,
    cases: adjudication.cases.map((row) =>
      row.caseId === 'data-mapping'
        ? {
            ...row,
            claims: [
              {
                actual: sqlPreference,
                verdict: 'unsupported',
                annotationId: 'sql-preference',
              },
            ],
          }
        : row,
    ),
  };
  const withoutSqlCredit = accepted(
    scoreScreeningEvaluationV2(run, labels, alternate),
  );
  expect(withoutSqlCredit.metrics.technicalRecognition).toEqual({
    numerator: 0,
    denominator: 2,
    value: 0,
  });
  expect(withoutSqlCredit.matrix).toEqual(report.matrix);
  expect(withoutSqlCredit.adjudicationHash).not.toBe(report.adjudicationHash);

  expect(
    scoreScreeningEvaluationV2(
      { ...run, schemaVersion: 1 },
      labels,
      adjudication,
    ),
  ).toMatchObject({
    kind: 'unresolved',
  });
});
