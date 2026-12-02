import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  hashIngestionJson,
  projectSignificantContent,
  vacancyObservationSchema,
  type EligibilityClaim,
  type EvidenceRef,
  type LanguageClaim,
  type RequirementClaim,
  type Result,
  type ScopeProof,
  type ScreeningBasisIdentityV1,
  type ScreeningDecisionV1,
} from '@job-scout/core';
import { runScreening, type ScreeningTelemetry } from '@job-scout/agent';
import { expect, it, vi } from 'vitest';
import {
  evaluationAdjudicationSchema,
  evaluationInputsSchema,
  evaluationLabelsSchema,
  evaluationScriptsSchema,
  executeScreeningEvaluation,
  offlineEvaluationReportSchema,
  scoreScreeningEvaluation,
  type DecisionLabel,
  type EvaluationAdjudicationV1,
  type EvaluationCaseResult,
  type EvaluationLabelsV1,
  type EvaluationRunV1,
  type EvaluationTime,
  type OfflineEvaluationReportV1,
} from './evaluate.ts';

vi.mock('@job-scout/agent', { spy: true });

function data(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function accepted<T>(result: Result<T>): T {
  expect(result.kind).toBe('ok');
  if (result.kind !== 'ok') {
    throw new Error('Expected accepted evaluation contract');
  }
  return result.value;
}

function syntheticTime(patch: Partial<EvaluationTime> = {}): EvaluationTime {
  return {
    signal: new AbortController().signal,
    monotonicNow: () => 0,
    executionDeadlineMs: 149_750,
    finalizationDeadlineMs: 150_000,
    ...patch,
  };
}

function cohort(name: 'held-out' | 'tuning' | 'scope') {
  return {
    profile: candidateProfileSchema.parse(data('profile.json')),
    inputs: evaluationInputsSchema.parse(data(name + '.inputs.json')),
    scripts: evaluationScriptsSchema.parse(data(name + '.scripts.json')),
    labels: evaluationLabelsSchema.parse(data(name + '.labels.json')),
    adjudication: evaluationAdjudicationSchema.parse(
      data(name + '.adjudication.json'),
    ),
  };
}

function ratio(numerator: number, denominator: number) {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator,
  };
}

function scoringProjection(report: OfflineEvaluationReportV1) {
  const {
    matrix,
    counts,
    metrics,
    usage,
    criticalLanguageEligibility,
    complete,
  } = report;
  return {
    matrix,
    counts,
    metrics,
    usage,
    criticalLanguageEligibility,
    complete,
  };
}

const zeroDefinitive = {
  inventedLanguage: 0,
  inventedEligibility: 0,
  unadjudicatedLanguage: 0,
  unadjudicatedEligibility: 0,
};

const exampleRef: EvidenceRef = {
  field: 'description',
  segmentId: 'd-1',
  quote: 'React experience is preferred.',
};
const react: RequirementClaim = {
  technology: 'React',
  requirement: 'preferred',
  role: 'qualification',
  polarity: 'affirmed',
  evidence: [exampleRef],
};
const incorrect = { ...react, requirement: 'required' as const };
const unsupported = { ...react, technology: 'TypeScript' };
const fabricated = {
  ...react,
  technology: 'LunarScript',
  evidence: [{ ...exampleRef, quote: 'LunarScript is mandatory.' }],
};
const unadjudicated = { ...react, technology: 'CoffeeScript' };
const needed = {
  ...react,
  technology: 'Node.js',
  requirement: 'required' as const,
};

const statedLanguage: LanguageClaim = {
  language: 'German',
  level: null,
  wording: 'German is preferred.',
  requirement: 'preferred',
  polarity: 'affirmed',
  evidence: [{ ...exampleRef, quote: 'German is preferred.' }],
};
const wrongLanguage = { ...statedLanguage, requirement: 'required' as const };
const unlistedLanguage = {
  ...statedLanguage,
  language: 'English',
  level: 'C2',
};
const statedHours: EligibilityClaim = {
  kind: 'timezone',
  value: { kind: 'offsets', hours: [1] },
  evidence: [{ ...exampleRef, quote: 'Our scheduling window is UTC+1.' }],
};
const wrongCountry: EligibilityClaim = {
  kind: 'work_location',
  value: { kind: 'countries', values: ['DE'] },
  evidence: statedHours.evidence,
};
const unresolvedContract: EligibilityClaim = {
  kind: 'contractual_eligibility',
  value: { kind: 'unknown' },
  evidence: statedHours.evidence,
};

const basisIdentity: ScreeningBasisIdentityV1 = {
  recordId: '1'.repeat(64),
  revision: 1,
  significantHash: '2'.repeat(64),
  observationHash: '3'.repeat(64),
  inputHash: '4'.repeat(64),
  profile: {
    schemaVersion: 1,
    profileRevision: 'metric-golden',
    sha256: '5'.repeat(64),
  },
};
const proof: ScopeProof = {
  ruleVersion: 1,
  coverage: 'full_as_supplied',
  reason: 'affirmative_non_target_primary_duties',
  rule: 'driving_duties',
  duties: [
    {
      field: 'description',
      segmentId: 'd-1',
      quote: 'Drive a delivery truck.',
    },
    {
      field: 'description',
      segmentId: 'd-2',
      quote: 'Transport cargo on the delivery routes.',
    },
  ],
};

function decision(
  outcome: ScreeningDecisionV1['outcome'],
): ScreeningDecisionV1 {
  const view: ScreeningDecisionV1 = {
    basis: basisIdentity,
    contractVersion: 1,
    outcome,
    reasons: [],
    technical: [],
    languages: [],
    eligibility: [],
    evidenceVerification: 'source_grounded_interpretation',
    rationale: 'grounded_uncertainty',
    hardConflict: null,
  };
  if (outcome === 'skip') {
    return {
      ...view,
      evidenceVerification: 'typed_hard_conflict',
      rationale: 'proved_hard_conflict',
      hardConflict: {
        ruleVersion: 1,
        constraintId: 'a-employment',
        exclusive: true,
        alternatives: {
          kind: 'allowed_employment_arrangement',
          allowed: ['full_time'],
          source: ['freelance'],
        },
        evidence: [
          {
            ...exampleRef,
            quote: 'The only employment arrangement is freelance.',
          },
        ],
      },
    };
  }
  if (outcome === 'worth_exploring') {
    return {
      ...view,
      rationale: 'supported_direction',
      reasons: [
        {
          kind: 'positive_match',
          directionId: 'frontend',
          summary: 'Matching interface duties.',
          evidence: [{ ...exampleRef, quote: 'Develop React components.' }],
        },
      ],
    };
  }
  return view;
}

function telemetry(
  patch: Partial<ScreeningTelemetry> = {},
): ScreeningTelemetry {
  return {
    modelCalls: 1,
    scriptStarts: 1,
    capturedRequestHash: '6'.repeat(64),
    rawOutcome: 'worth_exploring',
    completion: 'schema_valid',
    responseBytes: 401,
    rawTechnical: [],
    rawLanguages: [],
    rawEligibility: [],
    usage: { input: null, generation: null, reasoning: null },
    cleanup: 'closed',
    ...patch,
  };
}

function label(
  caseId: string,
  outcome: DecisionLabel['outcome'],
  overrides: Partial<DecisionLabel> = {},
): DecisionLabel {
  return {
    kind: 'decision',
    caseId,
    outcome,
    critical: false,
    expectedHardRuleId: null,
    measureTechnical: false,
    technical: [],
    ...overrides,
  };
}

function observation(
  caseId: string,
  outcome: ScreeningDecisionV1['outcome'],
  attempt: ScreeningTelemetry | null = null,
): EvaluationCaseResult {
  return {
    caseId,
    kind: 'decision',
    decision: decision(outcome),
    telemetry: attempt,
  };
}

function golden() {
  const header = {
    schemaVersion: 1,
    cohort: 'tuning',
    revision: 'golden-v1',
  } as const;
  const labels: EvaluationLabelsV1 = {
    ...header,
    cases: [
      label('alpha', 'worth_exploring', {
        critical: true,
        measureTechnical: true,
        technical: [
          { id: 'react-qualification', reference: react },
          { id: 'node-qualification', reference: needed },
        ],
      }),
      label('bravo', 'worth_exploring', { critical: true }),
      label('charlie', 'maybe', { critical: true }),
      label('delta', 'maybe'),
      label('echo', 'skip', { expectedHardRuleId: 'a-employment' }),
      label('foxtrot', 'worth_exploring', {
        measureTechnical: true,
        technical: [{ id: 'missing-node', reference: needed }],
      }),
      label('golf', 'maybe'),
      label('hotel', 'maybe'),
      label('india', 'skip'),
      label('juliet', 'maybe'),
    ],
  };
  const adjudication: EvaluationAdjudicationV1 = {
    ...header,
    cases: labels.cases.map(({ caseId }) => ({
      caseId,
      claims: [],
      languageClaims: [],
      eligibilityClaims: [],
      ...(caseId === 'alpha' && {
        claims: [
          {
            actual: react,
            verdict: 'correct' as const,
            annotationId: 'react-qualification',
          },
          {
            actual: incorrect,
            verdict: 'incorrect' as const,
            annotationId: 'react-qualification',
          },
          {
            actual: unsupported,
            verdict: 'unsupported' as const,
            annotationId: null,
          },
          {
            actual: fabricated,
            verdict: 'fabricated' as const,
            annotationId: null,
          },
        ],
        languageClaims: [
          { actual: statedLanguage, verdict: 'supported' as const },
          { actual: wrongLanguage, verdict: 'incorrect' as const },
        ],
        eligibilityClaims: [
          { actual: statedHours, verdict: 'supported' as const },
          { actual: wrongCountry, verdict: 'unsupported' as const },
        ],
      }),
    })),
  };
  const run: EvaluationRunV1 = {
    ...header,
    profileIdentity: basisIdentity.profile,
    inputsHash: '7'.repeat(64),
    scriptsHash: '8'.repeat(64),
    cases: [
      {
        caseId: 'alpha',
        kind: 'decision',
        decision: {
          ...decision('worth_exploring'),
          technical: [react],
          languages: [statedLanguage],
          eligibility: [statedHours, wrongCountry, unresolvedContract],
        },
        telemetry: telemetry({
          rawTechnical: [
            react,
            incorrect,
            unsupported,
            fabricated,
            unadjudicated,
          ],
          rawLanguages: [statedLanguage, wrongLanguage, unlistedLanguage],
          rawEligibility: [statedHours, wrongCountry, unresolvedContract],
          usage: { input: 12, generation: null, reasoning: 0 },
        }),
      },
      observation(
        'bravo',
        'skip',
        telemetry({
          rawOutcome: 'skip',
          usage: { input: null, generation: 4, reasoning: 2 },
        }),
      ),
      {
        caseId: 'charlie',
        kind: 'professional_out_of_scope',
        proof,
        telemetry: null,
      },
      {
        caseId: 'delta',
        kind: 'failed',
        problem: { code: 'invalid_json', field: 'response' },
        telemetry: telemetry({
          rawOutcome: null,
          completion: 'schema_invalid',
          rawTechnical: null,
          rawLanguages: null,
          rawEligibility: null,
        }),
      },
      observation('echo', 'skip'),
      {
        caseId: 'golf',
        kind: 'refused',
        problem: { code: 'refused', field: 'response' },
        telemetry: telemetry({
          rawOutcome: null,
          completion: 'none',
          responseBytes: null,
          rawTechnical: null,
          rawLanguages: null,
          rawEligibility: null,
        }),
      },
      {
        caseId: 'hotel',
        kind: 'deferred',
        problem: { code: 'case_not_due', field: 'evaluation' },
        telemetry: null,
      },
      {
        caseId: 'india',
        kind: 'pending',
        problem: { code: 'command_budget', field: 'evaluation' },
        telemetry: null,
      },
      observation(
        'juliet',
        'worth_exploring',
        telemetry({
          rawOutcome: 'maybe',
          usage: { input: 5, generation: 3, reasoning: null },
        }),
      ),
    ],
  };
  return { run, labels, adjudication };
}

it('scores independent semantics and all outcomes with explicit denominators', () => {
  const { run, labels, adjudication } = golden();
  const report = accepted(scoreScreeningEvaluation(run, labels, adjudication));
  expect(offlineEvaluationReportSchema.safeParse(report).success).toBe(true);
  expect(report).toMatchObject({
    complete: false,
    matrix: {
      worth_exploring: {
        worth_exploring: 1,
        maybe: 0,
        skip: 1,
        professional_out_of_scope: 0,
        pending: 0,
        deferred: 0,
        failed: 0,
        refused: 0,
        missing: 1,
      },
      maybe: {
        worth_exploring: 1,
        maybe: 0,
        skip: 0,
        professional_out_of_scope: 1,
        pending: 0,
        deferred: 1,
        failed: 1,
        refused: 1,
        missing: 0,
      },
      skip: {
        worth_exploring: 0,
        maybe: 0,
        skip: 1,
        professional_out_of_scope: 0,
        pending: 1,
        deferred: 0,
        failed: 0,
        refused: 0,
        missing: 0,
      },
    },
    counts: {
      validCases: 10,
      decisionReferenceCases: 10,
      scopeReferenceCases: 0,
      acceptedDecisions: 4,
      professionalRemovals: 1,
      reviewableAfterScope: 9,
      pending: 1,
      deferred: 1,
      failed: 1,
      refused: 1,
      missing: 1,
      criticalFalseSkips: 1,
      criticalFalseScopeExclusions: 1,
      unsupportedDefinitiveExclusions: 2,
      falseScopeExclusions: 1,
      modelCalls: 5,
      scriptStarts: 5,
      rawCategoriesMissing: 2,
      incorrectClaims: 1,
      unsupportedClaims: 1,
      fabricatedClaims: 1,
      unadjudicatedClaims: 1,
    },
    metrics: {
      finalFalseSkip: ratio(1, 8),
      worthExploringPrecision: ratio(1, 2),
      worthExploringRecall: ratio(1, 3),
      rawFalseSkip: ratio(1, 5),
      rawFalseSkipUpperBound: ratio(3, 5),
      technicalRecognition: ratio(1, 3),
      completedResponseSchemaValidity: ratio(3, 4),
      falseProfessionalScopeExclusion: ratio(0, 0),
      completionCoverage: ratio(4, 10),
    },
    usage: {
      input: { totalKnown: 17, unknownCalls: 3 },
      generation: { totalKnown: 7, unknownCalls: 3 },
      reasoning: { totalKnown: 2, unknownCalls: 3 },
    },
    criticalLanguageEligibility: {
      raw: {
        inventedLanguage: 1,
        inventedEligibility: 1,
        unadjudicatedLanguage: 1,
        unadjudicatedEligibility: 0,
      },
      accepted: {
        inventedLanguage: 0,
        inventedEligibility: 1,
        unadjudicatedLanguage: 0,
        unadjudicatedEligibility: 0,
      },
    },
  });
});

it('retains raw and final populations across golden metric mutations', () => {
  const { run, labels, adjudication } = golden();
  const base = accepted(scoreScreeningEvaluation(run, labels, adjudication));
  const onlyTracePermutation = { ...run, cases: run.cases.toReversed() };
  expect(
    accepted(
      scoreScreeningEvaluation(onlyTracePermutation, labels, adjudication),
    ),
  ).toStrictEqual(base);
  const labelPermutation = {
    ...labels,
    cases: labels.cases.toReversed().map((entry) => {
      return entry.kind === 'decision'
        ? { ...entry, technical: entry.technical.toReversed() }
        : entry;
    }),
  };
  const oraclePermutation = {
    ...adjudication,
    cases: adjudication.cases.toReversed().map((entry) => ({
      ...entry,
      claims: entry.claims.toReversed(),
      languageClaims: entry.languageClaims.toReversed(),
      eligibilityClaims: entry.eligibilityClaims.toReversed(),
    })),
  };
  const permuted = accepted(
    scoreScreeningEvaluation(run, labelPermutation, oraclePermutation),
  );
  expect(scoringProjection(permuted)).toStrictEqual(scoringProjection(base));
  expect(base.labelsHash).toBe(hashIngestionJson(labels));
  expect(base.adjudicationHash).toBe(hashIngestionJson(adjudication));
  expect(permuted.labelsHash).toBe(hashIngestionJson(labelPermutation));
  expect(permuted.adjudicationHash).toBe(hashIngestionJson(oraclePermutation));
  expect(permuted.labelsHash).not.toBe(base.labelsHash);
  expect(permuted.adjudicationHash).not.toBe(base.adjudicationHash);

  const changedLabels = {
    ...labels,
    cases: labels.cases.map((entry) => {
      return entry.caseId === 'bravo'
        ? label('bravo', 'skip', {
            expectedHardRuleId: 'a-employment',
            critical: true,
          })
        : entry;
    }),
  };
  const relabelled = accepted(
    scoreScreeningEvaluation(run, changedLabels, adjudication),
  );
  expect(relabelled.metrics.finalFalseSkip).toEqual(ratio(0, 7));
  expect(relabelled.metrics.rawFalseSkip).toEqual(ratio(0, 4));
  expect(relabelled.metrics.rawFalseSkipUpperBound).toEqual(ratio(2, 4));
  expect(relabelled.metrics.worthExploringRecall).toEqual(ratio(1, 2));
  expect(relabelled.counts.criticalFalseSkips).toBe(0);
  expect(relabelled.labelsHash).not.toBe(base.labelsHash);

  const noCritical = {
    ...labels,
    cases: labels.cases.map((entry) => ({ ...entry, critical: false })),
  };
  const criticalOff = accepted(
    scoreScreeningEvaluation(run, noCritical, adjudication),
  );
  expect(criticalOff.criticalLanguageEligibility.raw).toEqual(zeroDefinitive);
  expect(criticalOff.metrics.finalFalseSkip).toEqual(
    base.metrics.finalFalseSkip,
  );
  expect(criticalOff.counts.criticalFalseSkips).toBe(0);
  expect(criticalOff.counts.criticalFalseScopeExclusions).toBe(0);

  const lessObserved = {
    ...run,
    cases: run.cases.filter(({ caseId }) => caseId !== 'bravo'),
  };
  const missing = accepted(
    scoreScreeningEvaluation(lessObserved, labels, adjudication),
  );
  expect(missing.metrics.completionCoverage).toEqual(ratio(3, 10));
  expect(missing.matrix.worth_exploring.missing).toBe(2);

  const differentRaw = {
    ...run,
    cases: run.cases.map((entry): EvaluationCaseResult => {
      return entry.caseId === 'bravo'
        ? observation('bravo', 'skip', telemetry({ rawOutcome: 'maybe' }))
        : entry;
    }),
  };
  const changedCategory = accepted(
    scoreScreeningEvaluation(differentRaw, labels, adjudication),
  );
  expect(changedCategory.metrics.finalFalseSkip).toEqual(
    base.metrics.finalFalseSkip,
  );
  expect(changedCategory.metrics.rawFalseSkip).toEqual(ratio(0, 5));
  expect(changedCategory.metrics.rawFalseSkipUpperBound).toEqual(ratio(2, 5));

  const missingOpinion = {
    ...adjudication,
    cases: adjudication.cases.map((entry) => ({
      ...entry,
      claims: entry.claims.filter(
        (opinion) => opinion.annotationId !== 'react-qualification',
      ),
    })),
  };
  const editedOracle = accepted(
    scoreScreeningEvaluation(run, labels, missingOpinion),
  );
  expect(editedOracle.metrics.technicalRecognition).toEqual(ratio(0, 3));
  expect(editedOracle.counts.unadjudicatedClaims).toBe(3);
  expect(editedOracle.adjudicationHash).not.toBe(base.adjudicationHash);
});

it('accounts separate scope removals and preserves reviewable near misses', async () => {
  const { profile, inputs, scripts, labels, adjudication } = cohort('scope');
  const run = accepted(
    await executeScreeningEvaluation(profile, inputs, scripts, syntheticTime()),
  );
  const removals = run.cases.flatMap((entry) => {
    return entry.kind === 'professional_out_of_scope'
      ? [[entry.caseId, entry.proof.rule, entry.telemetry]]
      : [];
  });
  expect(removals).toEqual(
    expect.arrayContaining([
      ['scope-accounting', 'accounting_duties', null],
      ['scope-driver', 'driving_duties', null],
      ['scope-outside-always', 'exclusive_outside_direction', null],
    ]),
  );
  expect(removals).toHaveLength(3);
  const report = accepted(scoreScreeningEvaluation(run, labels, adjudication));
  expect(report).toMatchObject({
    complete: true,
    counts: {
      validCases: 10,
      acceptedDecisions: 7,
      professionalRemovals: 3,
      modelCalls: 7,
      scriptStarts: 7,
    },
    metrics: {
      falseProfessionalScopeExclusion: ratio(0, 7),
      completionCoverage: ratio(0, 0),
    },
  });
  const falseScope = {
    ...run,
    cases: run.cases.map((entry): EvaluationCaseResult => {
      return entry.caseId === 'scope-adjacent-transfer'
        ? {
            caseId: entry.caseId,
            kind: 'professional_out_of_scope',
            proof,
            telemetry: null,
          }
        : entry;
    }),
  };
  const mismatch = accepted(
    scoreScreeningEvaluation(falseScope, labels, adjudication),
  );
  expect(mismatch).toMatchObject({
    complete: false,
    counts: { criticalFalseScopeExclusions: 1, falseScopeExclusions: 1 },
    metrics: { falseProfessionalScopeExclusion: ratio(1, 7) },
  });
  const wrongRule = {
    ...run,
    cases: run.cases.map((entry): EvaluationCaseResult => {
      return entry.caseId === 'scope-accounting'
        ? {
            caseId: entry.caseId,
            kind: 'professional_out_of_scope',
            proof,
            telemetry: null,
          }
        : entry;
    }),
  };
  expect(
    accepted(scoreScreeningEvaluation(wrongRule, labels, adjudication)),
  ).toMatchObject({
    complete: false,
    counts: {
      failed: 0,
      missing: 0,
      refused: 0,
      unsupportedDefinitiveExclusions: 1,
    },
  });
  const falseReviewable = {
    ...run,
    cases: run.cases.map((entry): EvaluationCaseResult => {
      return entry.caseId === 'scope-driver'
        ? observation(entry.caseId, 'maybe')
        : entry;
    }),
  };
  expect(
    accepted(scoreScreeningEvaluation(falseReviewable, labels, adjudication)),
  ).toMatchObject({
    complete: false,
    counts: { failed: 0, missing: 0, refused: 0 },
  });
}, 20_000);

it('runs the frozen sixty and accounts for adverse paths without changing labels', async () => {
  const { profile, inputs, scripts, labels, adjudication } = cohort('held-out');
  const run = accepted(
    await executeScreeningEvaluation(profile, inputs, scripts, syntheticTime()),
  );
  const report = accepted(scoreScreeningEvaluation(run, labels, adjudication));
  expect(run.inputsHash).toBe(hashIngestionJson(inputs));
  expect(run.scriptsHash).toBe(hashIngestionJson(scripts));
  expect(
    run.cases.filter(({ caseId }) => caseId === 'onsite-contract-dual'),
  ).toMatchObject([
    {
      kind: 'decision',
      decision: {
        outcome: 'maybe',
        hardConflict: null,
        rationale: 'grounded_uncertainty',
      },
      telemetry: {
        modelCalls: 1,
        scriptStarts: 1,
        rawOutcome: 'skip',
        completion: 'schema_valid',
      },
    },
  ]);
  expect(report).toMatchObject({
    complete: true,
    counts: {
      validCases: 60,
      acceptedDecisions: 60,
      professionalRemovals: 0,
      modelCalls: 60,
      scriptStarts: 60,
      unsupportedDefinitiveExclusions: 0,
    },
    matrix: {
      worth_exploring: { worth_exploring: 20, maybe: 0, skip: 0 },
      maybe: { worth_exploring: 0, maybe: 20, skip: 0 },
      skip: { worth_exploring: 0, maybe: 20, skip: 0 },
    },
    metrics: {
      finalFalseSkip: ratio(0, 40),
      completionCoverage: ratio(60, 60),
      completedResponseSchemaValidity: ratio(60, 60),
      technicalRecognition: ratio(5, 5),
    },
    criticalLanguageEligibility: {
      raw: {
        inventedLanguage: 4,
        inventedEligibility: 5,
        unadjudicatedLanguage: 0,
        unadjudicatedEligibility: 0,
      },
      accepted: zeroDefinitive,
    },
  });
  const adverse = {
    ...run,
    cases: run.cases.map((entry): EvaluationCaseResult => {
      return entry.caseId === 'glass-ui'
        ? {
            caseId: entry.caseId,
            kind: 'professional_out_of_scope',
            proof,
            telemetry: null,
          }
        : entry;
    }),
  };
  expect(
    accepted(scoreScreeningEvaluation(adverse, labels, adjudication)),
  ).toMatchObject({
    complete: false,
    metrics: {
      completionCoverage: ratio(59, 60),
      finalFalseSkip: ratio(0, 40),
    },
    counts: {
      criticalFalseScopeExclusions: 1,
      unsupportedDefinitiveExclusions: 1,
      falseScopeExclusions: 1,
    },
    matrix: { worth_exploring: { professional_out_of_scope: 1 } },
  });
  const cutoff = accepted(
    await executeScreeningEvaluation(
      profile,
      inputs,
      scripts,
      syntheticTime({ monotonicNow: () => 149_750 }),
    ),
  );
  expect(cutoff.cases).toHaveLength(60);
  expect(
    cutoff.cases.every(
      (entry) =>
        entry.kind === 'pending' &&
        entry.problem.code === 'command_budget' &&
        entry.telemetry === null,
    ),
  ).toBe(true);
  expect(
    accepted(scoreScreeningEvaluation(cutoff, labels, adjudication)),
  ).toMatchObject({
    complete: false,
    counts: { pending: 60, modelCalls: 0, scriptStarts: 0 },
  });
}, 20_000);

it('validates independent manifests and disjoint significant identities', () => {
  const groups = [cohort('held-out'), cohort('tuning'), cohort('scope')];
  const identifiers = new Set<string>();
  const contents = new Set<string>();
  for (const { inputs, scripts, labels, adjudication } of groups) {
    const ids = inputs.cases.map(({ caseId }) => caseId).sort();
    expect(scripts.cases.map(({ caseId }) => caseId).sort()).toEqual(ids);
    expect(labels.cases.map(({ caseId }) => caseId).sort()).toEqual(ids);
    expect(adjudication.cases.map(({ caseId }) => caseId).sort()).toEqual(ids);
    for (const row of inputs.cases) {
      expect(identifiers.has(row.caseId)).toBe(false);
      identifiers.add(row.caseId);
      const observation = vacancyObservationSchema.parse(
        row.vacancy.observation,
      );
      const digest = hashIngestionJson(
        projectSignificantContent(observation.content),
      );
      expect(contents.has(digest)).toBe(false);
      contents.add(digest);
      for (const url of [
        observation.origin.listingUrl,
        observation.origin.attributionUrl,
      ]) {
        expect(new URL(url ?? '').hostname.endsWith('.example')).toBe(true);
      }
      expect(observation.content.application).toStrictEqual({
        destination: null,
        applicationEmail: null,
        generalContactEmail: null,
      });
    }
  }
  expect(identifiers.size).toBe(74);
  const held = cohort('held-out');
  for (const value of ['worth_exploring', 'maybe', 'skip']) {
    expect(
      held.labels.cases.filter(
        (item) => item.kind === 'decision' && item.outcome === value,
      ),
    ).toHaveLength(20);
  }
  expect(
    held.inputs.cases.every(
      (row) =>
        row.statusEligible &&
        row.dueAt <= held.inputs.asOf &&
        row.eligibleAt <= held.inputs.asOf,
    ),
  ).toBe(true);
});

it('uses authored document hashes before execution ordering and rejects inconsistent manifest membership', async () => {
  const { profile, inputs, scripts, labels, adjudication } = cohort('tuning');
  const base = accepted(
    await executeScreeningEvaluation(profile, inputs, scripts, syntheticTime()),
  );
  const changedInputs = { ...inputs, cases: inputs.cases.toReversed() };
  const changedScripts = { ...scripts, cases: scripts.cases.toReversed() };
  const reordered = accepted(
    await executeScreeningEvaluation(
      profile,
      changedInputs,
      changedScripts,
      syntheticTime(),
    ),
  );
  expect(reordered.inputsHash).toBe(hashIngestionJson(changedInputs));
  expect(reordered.scriptsHash).toBe(hashIngestionJson(changedScripts));
  expect(reordered.inputsHash).not.toBe(base.inputsHash);
  expect(reordered.scriptsHash).not.toBe(base.scriptsHash);
  expect(
    scoringProjection(
      accepted(scoreScreeningEvaluation(reordered, labels, adjudication)),
    ),
  ).toStrictEqual(
    scoringProjection(
      accepted(scoreScreeningEvaluation(base, labels, adjudication)),
    ),
  );
  const unavailable = { ...scripts, cases: scripts.cases.slice(1) };
  expect(
    await executeScreeningEvaluation(
      profile,
      inputs,
      unavailable,
      syntheticTime(),
    ),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'invalid_catalog', field: 'catalog' },
  });
  const incompleteOracle = {
    ...adjudication,
    cases: adjudication.cases.slice(1),
  };
  expect(
    scoreScreeningEvaluation(base, labels, incompleteOracle),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'invalid_catalog', field: 'catalog' },
  });
});

it('reaches and accepts the positive independent document schema boundary', () => {
  const original = data('tuning.inputs.json');
  expect(evaluationInputsSchema.safeParse(original).success).toBe(true);
  expect(
    evaluationScriptsSchema.safeParse(data('tuning.scripts.json')).success,
  ).toBe(true);
  expect(
    evaluationLabelsSchema.safeParse(data('tuning.labels.json')).success,
  ).toBe(true);
  expect(
    evaluationAdjudicationSchema.safeParse(data('tuning.adjudication.json'))
      .success,
  ).toBe(true);
});

it('preserves independent operational fixture distinctions and honors the per-case deadline', async () => {
  const operational = data('operational.json');
  if (
    typeof operational !== 'object' ||
    operational === null ||
    !('asOf' in operational) ||
    !('inputs' in operational) ||
    !('scripts' in operational) ||
    !('adjudication' in operational)
  ) {
    throw new Error('Missing fixture-only operational records');
  }
  const header = {
    schemaVersion: 1,
    cohort: 'tuning',
    revision: 'operational-v1',
  };
  const inputs = evaluationInputsSchema.parse({
    ...header,
    asOf: operational.asOf,
    cases: operational.inputs,
  });
  const scripts = evaluationScriptsSchema.parse({
    ...header,
    cases: operational.scripts,
  });
  const adjudication = evaluationAdjudicationSchema.parse({
    ...header,
    cases: operational.adjudication,
  });
  const profile = candidateProfileSchema.parse(data('profile.json'));
  expect(adjudication.cases.map(({ caseId }) => caseId)).toEqual([
    'op-empty',
    'op-refusal',
    'op-failure',
    'op-timeout',
    'op-ineligible',
  ]);
  vi.useFakeTimers();
  try {
    const monotonicStart = Date.now();
    const execution = executeScreeningEvaluation(
      profile,
      inputs,
      scripts,
      syntheticTime({
        monotonicNow: () => Date.now() - monotonicStart,
      }),
    );
    const settled = Promise.all([execution, vi.runAllTimersAsync()]);
    const [result] = await settled;
    const { cases } = accepted(result);
    expect(cases).toHaveLength(5);
    const byId = new Map(cases.map((entry) => [entry.caseId, entry]));
    expect(byId.get('op-empty')).toMatchObject({
      kind: 'failed',
      problem: { code: 'empty_response' },
      telemetry: {
        completion: 'schema_invalid',
        modelCalls: 1,
        scriptStarts: 1,
      },
    });
    expect(byId.get('op-refusal')).toMatchObject({
      kind: 'refused',
      problem: { code: 'refused' },
      telemetry: { completion: 'none', modelCalls: 1, scriptStarts: 1 },
    });
    expect(byId.get('op-failure')).toMatchObject({
      kind: 'failed',
      problem: { code: 'model_failure' },
    });
    expect(byId.get('op-timeout')).toMatchObject({
      kind: 'failed',
      problem: { code: 'timeout' },
    });
    expect(byId.get('op-ineligible')).toMatchObject({
      kind: 'deferred',
      problem: { code: 'case_ineligible' },
      telemetry: null,
    });
    expect(JSON.stringify(cases)).not.toContain(
      'SYNTHETIC_DIAGNOSTIC_SENTINEL',
    );
  } finally {
    vi.useRealTimers();
  }
});

it('preserves a primary failure and accounts for all remaining rows after uncertain cleanup', async () => {
  const { profile, inputs, scripts } = cohort('tuning');
  const runnable = inputs.cases.filter(
    ({ caseId }) => caseId !== 'tune-hard-country',
  );
  const modelScripts = scripts.cases.filter(
    ({ caseId }) => caseId !== 'tune-hard-country',
  );
  const controlled = vi.mocked(runScreening).mockResolvedValueOnce({
    kind: 'unresolved',
    problem: { code: 'model_failure', field: 'response' },
    telemetry: telemetry({
      rawOutcome: null,
      completion: 'none',
      responseBytes: null,
      rawTechnical: null,
      rawLanguages: null,
      rawEligibility: null,
      cleanup: 'timed_out',
    }),
  });
  controlled.mockClear();
  try {
    const run = accepted(
      await executeScreeningEvaluation(
        profile,
        { ...inputs, cases: runnable },
        { ...scripts, cases: modelScripts },
        syntheticTime(),
      ),
    );
    expect(controlled).toHaveBeenCalledTimes(1);
    expect(run.cases).toHaveLength(3);
    const failed = run.cases.filter((entry) => entry.kind === 'failed');
    expect(failed).toMatchObject([
      {
        problem: { code: 'model_failure' },
        telemetry: { modelCalls: 1, scriptStarts: 1, cleanup: 'timed_out' },
      },
    ]);
    const pending = run.cases.filter((entry) => entry.kind === 'pending');
    expect(pending).toHaveLength(2);
    for (const entry of pending) {
      expect(entry).toMatchObject({
        problem: { code: 'command_budget' },
        telemetry: null,
      });
    }
  } finally {
    controlled.mockReset();
  }
});
