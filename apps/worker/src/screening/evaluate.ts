import { z } from 'zod';
import {
  buildScreeningRequest,
  createScriptedScreeningModel,
  runScreening,
  screeningScriptSchema,
  screeningTelemetrySchema,
} from '@job-scout/agent';
import {
  canonicalIngestionJson,
  candidateProfileIdentitySchema,
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
  ingestionInstantSchema,
  isScreeningData,
  orderScreeningWork,
  prepareScreeningBasis,
  preScreenVacancy,
  projectSignificantContent,
  screeningDecisionSchema,
  screeningEligibilityClaimSchema,
  screeningHash,
  screeningId,
  screeningInt,
  screeningLanguageClaimSchema,
  screeningOutcomeSchema,
  screeningProblemSchema,
  screeningRequirementClaimSchema,
  screeningScopeProofSchema,
  screeningVacancyInputSchema,
  type ScreeningBasisV1,
  type ScreeningWorkItem,
} from '@job-scout/core';

import type { ScreeningScriptV1, ScreeningTelemetry } from '@job-scout/agent';
import type {
  CandidateProfileIdentityV1,
  CandidateProfileV1,
  EligibilityClaim,
  Id,
  Instant,
  LanguageClaim,
  Problem,
  RequirementClaim,
  Result,
  SafeInt,
  ScopeProof,
  ScreeningDecisionV1,
  ScreeningOutcome,
  ScreeningVacancyInputV1,
  Sha256,
} from '@job-scout/core';

type CatalogCohort = 'held-out' | 'tuning' | 'scope';
export interface CatalogHeader {
  schemaVersion: 1;
  cohort: CatalogCohort;
  revision: Id;
}
export interface EvaluationCase {
  caseId: Id;
  vacancy: ScreeningVacancyInputV1;
  statusEligible: boolean;
  dueAt: Instant;
  eligibleAt: Instant;
}
export type EvaluationInputsV1 = CatalogHeader & {
  asOf: Instant;
  cases: readonly EvaluationCase[];
};
export type EvaluationScriptsV1 = CatalogHeader & {
  cases: readonly { caseId: Id; script: ScreeningScriptV1 }[];
};
export interface TechnicalAnnotation {
  id: Id;
  reference: RequirementClaim;
}
export interface DecisionLabel {
  kind: 'decision';
  caseId: Id;
  outcome: ScreeningOutcome;
  critical: boolean;
  expectedHardRuleId: Id | null;
  measureTechnical: boolean;
  technical: readonly TechnicalAnnotation[];
}
export type ScopeLabel =
  | { kind: 'reference_out_of_scope'; caseId: Id; rule: ScopeProof['rule'] }
  | { kind: 'reference_reviewable'; caseId: Id; critical: boolean };
export type EvaluationLabelsV1 = CatalogHeader & {
  cases: readonly (DecisionLabel | ScopeLabel)[];
};
export type ClaimAdjudication =
  | { actual: RequirementClaim; verdict: 'correct'; annotationId: Id }
  | {
      actual: RequirementClaim;
      verdict: 'incorrect' | 'unsupported' | 'fabricated';
      annotationId: Id | null;
    };
export interface LanguageEligibilityAdjudication<T> {
  actual: T;
  verdict: 'supported' | 'incorrect' | 'unsupported' | 'fabricated';
}
export type EvaluationAdjudicationV1 = CatalogHeader & {
  cases: readonly {
    caseId: Id;
    claims: readonly ClaimAdjudication[];
    languageClaims: readonly LanguageEligibilityAdjudication<LanguageClaim>[];
    eligibilityClaims: readonly LanguageEligibilityAdjudication<EligibilityClaim>[];
  }[];
};
export type EvaluationCaseResult =
  | {
      caseId: Id;
      kind: 'decision';
      decision: ScreeningDecisionV1;
      telemetry: ScreeningTelemetry | null;
    }
  | {
      caseId: Id;
      kind: 'professional_out_of_scope';
      proof: ScopeProof;
      telemetry: null;
    }
  | {
      caseId: Id;
      kind: 'pending' | 'deferred' | 'failed' | 'refused';
      problem: Problem;
      telemetry: ScreeningTelemetry | null;
    };
export type EvaluationRunV1 = CatalogHeader & {
  profileIdentity: CandidateProfileIdentityV1;
  inputsHash: Sha256;
  scriptsHash: Sha256;
  cases: readonly EvaluationCaseResult[];
};
export interface EvaluationTime {
  signal: AbortSignal;
  monotonicNow: () => number;
  executionDeadlineMs: number;
  finalizationDeadlineMs: number;
}
export interface Ratio {
  numerator: SafeInt;
  denominator: SafeInt;
  value: number | null;
}
export type OutcomeColumn =
  | ScreeningOutcome
  | 'professional_out_of_scope'
  | 'pending'
  | 'deferred'
  | 'failed'
  | 'refused'
  | 'missing';
export type MetricName =
  | 'finalFalseSkip'
  | 'worthExploringPrecision'
  | 'worthExploringRecall'
  | 'rawFalseSkip'
  | 'rawFalseSkipUpperBound'
  | 'technicalRecognition'
  | 'completedResponseSchemaValidity'
  | 'falseProfessionalScopeExclusion'
  | 'completionCoverage';
export interface UsageTotals {
  input: { totalKnown: SafeInt; unknownCalls: SafeInt };
  generation: { totalKnown: SafeInt; unknownCalls: SafeInt };
  reasoning: { totalKnown: SafeInt; unknownCalls: SafeInt };
}
export interface CriticalLanguageEligibilityCounts {
  inventedLanguage: SafeInt;
  inventedEligibility: SafeInt;
  unadjudicatedLanguage: SafeInt;
  unadjudicatedEligibility: SafeInt;
}
export interface OfflineEvaluationReportV1 {
  schemaVersion: 1;
  mode: 'offline_scripted';
  cohort: CatalogCohort;
  revision: Id;
  profileIdentity: CandidateProfileIdentityV1;
  inputsHash: Sha256;
  scriptsHash: Sha256;
  labelsHash: Sha256;
  adjudicationHash: Sha256;
  instructionVersion: 'early-m3-screening-v1';
  screeningContractVersion: 1;
  model: 'jobscout-scripted-v1';
  matrix: Record<ScreeningOutcome, Record<OutcomeColumn, SafeInt>>;
  counts: {
    validCases: SafeInt;
    decisionReferenceCases: SafeInt;
    scopeReferenceCases: SafeInt;
    acceptedDecisions: SafeInt;
    professionalRemovals: SafeInt;
    reviewableAfterScope: SafeInt;
    pending: SafeInt;
    deferred: SafeInt;
    failed: SafeInt;
    refused: SafeInt;
    missing: SafeInt;
    criticalFalseSkips: SafeInt;
    criticalFalseScopeExclusions: SafeInt;
    unsupportedDefinitiveExclusions: SafeInt;
    falseScopeExclusions: SafeInt;
    modelCalls: SafeInt;
    scriptStarts: SafeInt;
    rawCategoriesMissing: SafeInt;
    incorrectClaims: SafeInt;
    unsupportedClaims: SafeInt;
    fabricatedClaims: SafeInt;
    unadjudicatedClaims: SafeInt;
  };
  metrics: Record<MetricName, Ratio>;
  usage: UsageTotals;
  criticalLanguageEligibility: {
    raw: CriticalLanguageEligibilityCounts;
    accepted: CriticalLanguageEligibilityCounts;
  };
  complete: boolean;
}

export const cohortSchema = z.enum(['held-out', 'tuning', 'scope']);
const header = {
  schemaVersion: z.literal(1),
  cohort: cohortSchema,
  revision: screeningId,
};

function plainDocument<S extends z.ZodType>(schema: S) {
  return z
    .unknown()
    .refine((value) => isScreeningData(value, 16, true))
    .pipe(schema);
}

function caseRows<S extends z.ZodType<{ caseId: string }>>(row: S) {
  return z
    .array(row)
    .max(60)
    .refine((rows) => unique(rows.map(({ caseId }) => caseId)));
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function cohortCount(cohort: CatalogCohort, count: number): boolean {
  switch (cohort) {
    case 'held-out':
      return count === 60;
    case 'tuning':
      return count >= 1 && count <= 40;
    case 'scope':
      return count >= 2 && count <= 60;
  }
}

function synthetic({ observation }: ScreeningVacancyInputV1): boolean {
  const { identity, origin, content } = observation;
  const { destination, applicationEmail, generalContactEmail } =
    content.application;
  return (
    identity.source === 'jobicy' &&
    applicationEmail === null &&
    generalContactEmail === null &&
    [origin.listingUrl, origin.attributionUrl, destination?.url].every(
      (link) =>
        !link || URL.parse(link)?.hostname.endsWith('.example') === true,
    )
  );
}

const caseSchema = z.strictObject({
  caseId: screeningId,
  vacancy: screeningVacancyInputSchema.refine(synthetic),
  statusEligible: z.boolean(),
  dueAt: ingestionInstantSchema,
  eligibleAt: ingestionInstantSchema,
});
export const evaluationInputsSchema = plainDocument(
  z
    .strictObject({
      ...header,
      asOf: ingestionInstantSchema,
      cases: caseRows(caseSchema),
    })
    .refine(({ cohort, asOf, cases }) => {
      return (
        cohortCount(cohort, cases.length) &&
        (cohort !== 'held-out' ||
          cases.every(({ statusEligible, dueAt, eligibleAt, vacancy }) => {
            const expiration = vacancy.observation.expiresAt;
            return (
              statusEligible &&
              dueAt <= asOf &&
              eligibleAt <= asOf &&
              (expiration === null || expiration > asOf)
            );
          })) &&
        unique(cases.map(({ vacancy }) => significantIdentity(vacancy)))
      );
    }),
);

export const evaluationScriptsSchema = plainDocument(
  z
    .strictObject({
      ...header,
      cases: caseRows(
        z.strictObject({ caseId: screeningId, script: screeningScriptSchema }),
      ),
    })
    .refine(({ cohort, cases }) => cohortCount(cohort, cases.length)),
);

const technicalAnnotations = z
  .array(
    z.strictObject({
      id: screeningId,
      reference: screeningRequirementClaimSchema,
    }),
  )
  .max(16)
  .refine((items) => unique(items.map(({ id }) => id)));
const decisionLabelSchema = z.strictObject({
  kind: z.literal('decision'),
  caseId: screeningId,
  outcome: screeningOutcomeSchema,
  critical: z.boolean(),
  expectedHardRuleId: screeningId.nullable(),
  measureTechnical: z.boolean(),
  technical: technicalAnnotations,
});
const labelSchema = z.discriminatedUnion('kind', [
  decisionLabelSchema,
  z.strictObject({
    kind: z.literal('reference_out_of_scope'),
    caseId: screeningId,
    rule: screeningScopeProofSchema.shape.rule,
  }),
  z.strictObject({
    kind: z.literal('reference_reviewable'),
    caseId: screeningId,
    critical: z.boolean(),
  }),
]);
export const evaluationLabelsSchema = plainDocument(
  z
    .strictObject({
      ...header,
      cases: caseRows(labelSchema),
    })
    .refine(({ cohort, cases }) => {
      if (!cohortCount(cohort, cases.length)) {
        return false;
      }
      if (cohort === 'scope') {
        return (
          cases.every(({ kind }) => kind !== 'decision') &&
          cases.some(({ kind }) => kind === 'reference_reviewable') &&
          cases.some(({ kind }) => kind === 'reference_out_of_scope')
        );
      }
      if (!cases.every((row) => row.kind === 'decision')) {
        return false;
      }
      return (
        cohort !== 'held-out' ||
        screeningOutcomeSchema.options.every(
          (outcome) =>
            cases.filter((row) => row.outcome === outcome).length === 20,
        )
      );
    }),
);

const technicalOpinionSchema = z.discriminatedUnion('verdict', [
  z.strictObject({
    actual: screeningRequirementClaimSchema,
    verdict: z.literal('correct'),
    annotationId: screeningId,
  }),
  z.strictObject({
    actual: screeningRequirementClaimSchema,
    verdict: z.enum(['incorrect', 'unsupported', 'fabricated']),
    annotationId: screeningId.nullable(),
  }),
]);
function uniqueOpinions<T extends z.ZodType<{ actual: unknown }>>(item: T) {
  return z
    .array(item)
    .max(16)
    .refine((claims) =>
      unique(claims.map(({ actual }) => canonicalIngestionJson(actual))),
    );
}
const semanticVerdict = z.enum([
  'supported',
  'incorrect',
  'unsupported',
  'fabricated',
]);
const adjudicationCase = z.strictObject({
  caseId: screeningId,
  claims: uniqueOpinions(technicalOpinionSchema),
  languageClaims: uniqueOpinions(
    z.strictObject({
      actual: screeningLanguageClaimSchema,
      verdict: semanticVerdict,
    }),
  ),
  eligibilityClaims: uniqueOpinions(
    z.strictObject({
      actual: screeningEligibilityClaimSchema,
      verdict: semanticVerdict,
    }),
  ),
});
export const evaluationAdjudicationSchema = plainDocument(
  z
    .strictObject({
      ...header,
      cases: caseRows(adjudicationCase),
    })
    .refine(({ cohort, cases }) => cohortCount(cohort, cases.length)),
);

const caseResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    caseId: screeningId,
    kind: z.literal('decision'),
    decision: screeningDecisionSchema,
    telemetry: screeningTelemetrySchema.nullable(),
  }),
  z.strictObject({
    caseId: screeningId,
    kind: z.literal('professional_out_of_scope'),
    proof: screeningScopeProofSchema,
    telemetry: z.null(),
  }),
  z.strictObject({
    caseId: screeningId,
    kind: z.literal(['pending', 'deferred', 'failed', 'refused']),
    problem: screeningProblemSchema,
    telemetry: screeningTelemetrySchema.nullable(),
  }),
]);
const runIdentity = {
  profileIdentity: candidateProfileIdentitySchema,
  inputsHash: screeningHash,
  scriptsHash: screeningHash,
};
export const evaluationRunSchema = plainDocument(
  z.strictObject({
    ...header,
    ...runIdentity,
    cases: caseRows(caseResultSchema),
  }),
);

const outcomeColumnSchema = z.enum([
  ...screeningOutcomeSchema.options,
  'professional_out_of_scope',
  'pending',
  'deferred',
  'failed',
  'refused',
  'missing',
]);
const countKeys = [
  'validCases',
  'decisionReferenceCases',
  'scopeReferenceCases',
  'acceptedDecisions',
  'professionalRemovals',
  'reviewableAfterScope',
  'pending',
  'deferred',
  'failed',
  'refused',
  'missing',
  'criticalFalseSkips',
  'criticalFalseScopeExclusions',
  'unsupportedDefinitiveExclusions',
  'falseScopeExclusions',
  'modelCalls',
  'scriptStarts',
  'rawCategoriesMissing',
  'incorrectClaims',
  'unsupportedClaims',
  'fabricatedClaims',
  'unadjudicatedClaims',
] as const;
const metricSchema = z.enum([
  'finalFalseSkip',
  'worthExploringPrecision',
  'worthExploringRecall',
  'rawFalseSkip',
  'rawFalseSkipUpperBound',
  'technicalRecognition',
  'completedResponseSchemaValidity',
  'falseProfessionalScopeExclusion',
  'completionCoverage',
]);
const ratioSchema = z
  .strictObject({
    numerator: screeningInt,
    denominator: screeningInt,
    value: z.number().min(0).max(1).nullable(),
  })
  .refine(
    ({ numerator, denominator, value }) =>
      numerator <= denominator &&
      value === (denominator === 0 ? null : numerator / denominator),
  );
const usageKeySchema = z.enum(['input', 'generation', 'reasoning']);
const semanticCountSchema = z.strictObject({
  inventedLanguage: screeningInt,
  inventedEligibility: screeningInt,
  unadjudicatedLanguage: screeningInt,
  unadjudicatedEligibility: screeningInt,
});
export const offlineEvaluationReportSchema = plainDocument(
  z.strictObject({
    ...header,
    ...runIdentity,
    labelsHash: screeningHash,
    adjudicationHash: screeningHash,
    mode: z.literal('offline_scripted'),
    instructionVersion: z.literal('early-m3-screening-v1'),
    screeningContractVersion: z.literal(1),
    model: z.literal('jobscout-scripted-v1'),
    matrix: z.record(
      screeningOutcomeSchema,
      z.record(outcomeColumnSchema, screeningInt),
    ),
    counts: z.record(z.enum(countKeys), screeningInt),
    metrics: z.record(metricSchema, ratioSchema),
    usage: z.record(
      usageKeySchema,
      z.strictObject({ totalKnown: screeningInt, unknownCalls: screeningInt }),
    ),
    criticalLanguageEligibility: z.strictObject({
      raw: semanticCountSchema,
      accepted: semanticCountSchema,
    }),
    complete: z.boolean(),
  }),
);

export function significantIdentity(vacancy: ScreeningVacancyInputV1): string {
  return hashIngestionJson(
    projectSignificantContent(vacancy.observation.content),
  );
}
function catalogProblem<T>(): Result<T> {
  return {
    kind: 'unresolved',
    problem: { code: 'invalid_catalog', field: 'catalog' },
  };
}
function joinedHeader(first: CatalogHeader, second: CatalogHeader): boolean {
  return first.cohort === second.cohort && first.revision === second.revision;
}
function indexRows<T extends { caseId: string }>(
  rows: readonly T[],
): ReadonlyMap<string, T> {
  return new Map(rows.map((row) => [row.caseId, row]));
}

function deferredCase(
  caseId: string,
  code: 'case_ineligible' | 'case_not_due' | 'case_expired',
): EvaluationCaseResult {
  return {
    caseId,
    kind: 'deferred',
    problem: { code, field: 'evaluation' },
    telemetry: null,
  };
}
function pendingCase(
  caseId: string,
  telemetry: ScreeningTelemetry | null = null,
): EvaluationCaseResult {
  return {
    caseId,
    kind: 'pending',
    problem: { code: 'command_budget', field: 'evaluation' },
    telemetry,
  };
}

function unresolvedCase(
  caseId: string,
  problem: Problem,
  telemetry: ScreeningTelemetry | null = null,
): EvaluationCaseResult {
  if (problem.code === 'refused') {
    return { caseId, kind: 'refused', problem, telemetry };
  }
  if (
    problem.code === 'request_too_large' ||
    problem.code === 'unsafe_input' ||
    (problem.code === 'projection_too_large' &&
      problem.field === 'vacancy.description')
  ) {
    return { caseId, kind: 'deferred', problem, telemetry };
  }
  return { caseId, kind: 'failed', problem, telemetry };
}

export async function executeScreeningEvaluation(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  scripts: EvaluationScriptsV1,
  time: EvaluationTime,
): Promise<Result<EvaluationRunV1>> {
  const checkedProfile = candidateProfileSchema.safeParse(profile);
  const checkedInputs = evaluationInputsSchema.safeParse(inputs);
  const checkedScripts = evaluationScriptsSchema.safeParse(scripts);
  if (
    !checkedProfile.success ||
    !checkedInputs.success ||
    !checkedScripts.success
  ) {
    return catalogProblem();
  }
  const input = checkedInputs.data;
  const replies = checkedScripts.data;
  const repliesByCase = indexRows(replies.cases);
  if (
    !joinedHeader(input, replies) ||
    input.cases.length !== replies.cases.length ||
    input.cases.some(({ caseId }) => !repliesByCase.has(caseId))
  ) {
    return catalogProblem();
  }
  const profileIdentity = getCandidateProfileIdentity(checkedProfile.data);
  if (profileIdentity.kind !== 'ok') {
    return catalogProblem();
  }

  const run = {
    schemaVersion: input.schemaVersion,
    cohort: input.cohort,
    revision: input.revision,
    profileIdentity: profileIdentity.value,
    inputsHash: hashIngestionJson(input),
    scriptsHash: hashIngestionJson(replies),
  };
  const results: EvaluationCaseResult[] = [];
  const prepared = new Map<string, ScreeningBasisV1>();
  const work: ScreeningWorkItem[] = [];
  const cutoff = () =>
    time.signal.aborted || time.monotonicNow() >= time.executionDeadlineMs;
  for (const row of input.cases) {
    const { caseId, dueAt, eligibleAt, statusEligible, vacancy } = row;
    if (cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const expiresAt = vacancy.observation.expiresAt;
    if (!statusEligible) {
      results.push(deferredCase(caseId, 'case_ineligible'));
      continue;
    }
    if (expiresAt !== null && expiresAt <= input.asOf) {
      results.push(deferredCase(caseId, 'case_expired'));
      continue;
    }
    if (dueAt > input.asOf || eligibleAt > input.asOf) {
      results.push(deferredCase(caseId, 'case_not_due'));
      continue;
    }
    const basis = prepareScreeningBasis(checkedProfile.data, vacancy);
    if (basis.kind !== 'ok') {
      results.push(unresolvedCase(caseId, basis.problem));
      continue;
    }
    const triage = preScreenVacancy(basis.value);
    if (triage.kind !== 'ok') {
      results.push(unresolvedCase(caseId, triage.problem));
      continue;
    }
    const disposition = triage.value;
    if (disposition.kind === 'hard_conflict') {
      results.push({
        caseId,
        kind: 'decision',
        decision: disposition.decision,
        telemetry: null,
      });
    } else if (disposition.kind === 'professional_out_of_scope') {
      results.push({
        caseId,
        kind: disposition.kind,
        proof: disposition.proof,
        telemetry: null,
      });
    } else {
      prepared.set(caseId, basis.value);
      work.push({
        caseId,
        dueAt,
        eligibleAt,
        expiresAt,
        relevance: disposition.kind,
      });
    }
  }
  const order = orderScreeningWork(work, input.asOf);
  if (order.kind !== 'ok') {
    return catalogProblem();
  }
  let cleanupUncertain = false;
  for (const caseId of order.value.ordered) {
    if (cleanupUncertain || cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const basis = prepared.get(caseId);
    const script = repliesByCase.get(caseId)?.script;
    if (!basis || !script) {
      return catalogProblem();
    }
    const request = buildScreeningRequest(basis);
    if (request.kind !== 'ok') {
      results.push(unresolvedCase(caseId, request.problem));
      continue;
    }
    const model = createScriptedScreeningModel(script);
    if (model.kind !== 'ok') {
      return catalogProblem();
    }
    const executionDeadlineMs = Math.min(
      time.executionDeadlineMs,
      time.monotonicNow() + 2_000,
    );
    const execution = await runScreening({
      basis,
      request: request.value,
      model: model.value,
      signal: time.signal,
      now: time.monotonicNow,
      executionDeadlineMs,
      cleanupDeadlineMs: Math.min(
        time.finalizationDeadlineMs,
        executionDeadlineMs + 250,
      ),
    });
    const { telemetry } = execution;
    cleanupUncertain =
      telemetry.cleanup === 'failed' || telemetry.cleanup === 'timed_out';
    if (execution.kind === 'accepted') {
      results.push({
        caseId,
        kind: 'decision',
        decision: execution.decision,
        telemetry,
      });
    } else if (
      execution.problem.code === 'cancelled' ||
      (execution.problem.code === 'timeout' && cutoff())
    ) {
      results.push(pendingCase(caseId, telemetry));
    } else {
      results.push(unresolvedCase(caseId, execution.problem, telemetry));
    }
  }
  return { kind: 'ok', value: { ...run, cases: results } };
}

function ratio(numerator: number, denominator: number): Ratio {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator,
  };
}

function zeroColumns(): Record<OutcomeColumn, number> {
  return {
    worth_exploring: 0,
    maybe: 0,
    skip: 0,
    professional_out_of_scope: 0,
    pending: 0,
    deferred: 0,
    failed: 0,
    refused: 0,
    missing: 0,
  };
}

function zeroCounts(): OfflineEvaluationReportV1['counts'] {
  return {
    validCases: 0,
    decisionReferenceCases: 0,
    scopeReferenceCases: 0,
    acceptedDecisions: 0,
    professionalRemovals: 0,
    reviewableAfterScope: 0,
    pending: 0,
    deferred: 0,
    failed: 0,
    refused: 0,
    missing: 0,
    criticalFalseSkips: 0,
    criticalFalseScopeExclusions: 0,
    unsupportedDefinitiveExclusions: 0,
    falseScopeExclusions: 0,
    modelCalls: 0,
    scriptStarts: 0,
    rawCategoriesMissing: 0,
    incorrectClaims: 0,
    unsupportedClaims: 0,
    fabricatedClaims: 0,
    unadjudicatedClaims: 0,
  };
}

function zeroSemanticCounts(): CriticalLanguageEligibilityCounts {
  return {
    inventedLanguage: 0,
    inventedEligibility: 0,
    unadjudicatedLanguage: 0,
    unadjudicatedEligibility: 0,
  };
}

function definitiveCounts<T>(
  claims: readonly T[],
  opinions: readonly LanguageEligibilityAdjudication<T>[],
  definitive: (claim: T) => boolean,
): { invented: number; unadjudicated: number } {
  const oracle = new Map(
    opinions.map(({ actual, verdict }) => [
      canonicalIngestionJson(actual),
      verdict,
    ]),
  );
  const keys = new Set(claims.filter(definitive).map(canonicalIngestionJson));
  let invented = 0;
  let unadjudicated = 0;
  for (const key of keys) {
    const verdict = oracle.get(key);
    if (!verdict) {
      unadjudicated += 1;
    } else if (verdict !== 'supported') {
      invented += 1;
    }
  }
  return { invented, unadjudicated };
}

type Opinions = EvaluationAdjudicationV1['cases'][number];
function scoreSemanticStage(
  totals: CriticalLanguageEligibilityCounts,
  languages: readonly LanguageClaim[],
  eligibility: readonly EligibilityClaim[],
  oracle: Opinions,
): void {
  const language = definitiveCounts(
    languages,
    oracle.languageClaims,
    (claim) =>
      claim.requirement !== 'unspecified' ||
      claim.level !== null ||
      claim.polarity === 'negated',
  );
  const facts = definitiveCounts(
    eligibility,
    oracle.eligibilityClaims,
    (claim) => claim.value.kind !== 'unknown',
  );
  totals.inventedLanguage += language.invented;
  totals.unadjudicatedLanguage += language.unadjudicated;
  totals.inventedEligibility += facts.invented;
  totals.unadjudicatedEligibility += facts.unadjudicated;
}

function scoreTechnical(
  counts: OfflineEvaluationReportV1['counts'],
  oracle: Opinions,
  observed: EvaluationCaseResult | undefined,
): number {
  const byClaim = new Map(
    oracle.claims.map((opinion) => [
      canonicalIngestionJson(opinion.actual),
      opinion,
    ]),
  );
  const raw = new Set(
    (observed?.telemetry?.rawTechnical ?? []).map(canonicalIngestionJson),
  );
  for (const claim of raw) {
    switch (byClaim.get(claim)?.verdict) {
      case 'correct':
        break;
      case 'incorrect':
        counts.incorrectClaims += 1;
        break;
      case 'unsupported':
        counts.unsupportedClaims += 1;
        break;
      case 'fabricated':
        counts.fabricatedClaims += 1;
        break;
      case undefined:
        counts.unadjudicatedClaims += 1;
        break;
    }
  }
  const recognized = new Set<string>();
  if (observed?.kind === 'decision') {
    for (const claim of observed.decision.technical) {
      const opinion = byClaim.get(canonicalIngestionJson(claim));
      if (opinion?.verdict === 'correct') {
        recognized.add(opinion.annotationId);
      }
    }
  }
  return recognized.size;
}

export function scoreScreeningEvaluation(
  run: EvaluationRunV1,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV1> {
  const trace = evaluationRunSchema.safeParse(run);
  const references = evaluationLabelsSchema.safeParse(labels);
  const oracleDocument = evaluationAdjudicationSchema.safeParse(adjudication);
  if (
    !trace.success ||
    !references.success ||
    !oracleDocument.success ||
    !joinedHeader(trace.data, references.data) ||
    !joinedHeader(trace.data, oracleDocument.data)
  ) {
    return catalogProblem();
  }
  const observed = indexRows(trace.data.cases);
  const oracle = indexRows(oracleDocument.data.cases);
  const referenceRows = indexRows(references.data.cases);
  if (
    oracle.size !== referenceRows.size ||
    [...observed.keys()].some((id) => !referenceRows.has(id))
  ) {
    return catalogProblem();
  }

  const matrix = {
    worth_exploring: zeroColumns(),
    maybe: zeroColumns(),
    skip: zeroColumns(),
  };
  const counts = zeroCounts();
  const usage = {
    input: { totalKnown: 0, unknownCalls: 0 },
    generation: { totalKnown: 0, unknownCalls: 0 },
    reasoning: { totalKnown: 0, unknownCalls: 0 },
  };
  const criticalLanguageEligibility = {
    raw: zeroSemanticCounts(),
    accepted: zeroSemanticCounts(),
  };
  let complete = true;
  let completedDecisions = 0;
  let scopeReviewable = 0;
  let falseScopeCompanion = 0;
  let reviewableDecisions = 0;
  let eligibleScripts = 0;
  let rawSkips = 0;
  let missingRawFromReviewableScripts = 0;
  let recognized = 0;
  let measured = 0;
  let schemaValid = 0;
  let schemaComplete = 0;
  let finalWorthExploring = 0;
  let referenceWorthExploring = 0;
  for (const reference of references.data.cases) {
    const opinion = oracle.get(reference.caseId);
    if (!opinion) {
      return catalogProblem();
    }
    const annotations = new Set(
      reference.kind === 'decision'
        ? reference.technical.map(({ id }) => id)
        : [],
    );
    if (
      opinion.claims.some(
        ({ annotationId }) =>
          annotationId !== null && !annotations.has(annotationId),
      )
    ) {
      return catalogProblem();
    }
    const row = observed.get(reference.caseId);
    const telemetry = row?.telemetry;
    const outcome =
      row?.kind === 'decision'
        ? row.decision.outcome
        : (row?.kind ?? 'missing');
    counts.validCases += 1;
    switch (outcome) {
      case 'worth_exploring':
      case 'maybe':
      case 'skip':
        counts.acceptedDecisions += 1;
        break;
      case 'professional_out_of_scope':
        counts.professionalRemovals += 1;
        break;
      default:
        counts[outcome] += 1;
        break;
    }
    const isFalseScope =
      row?.kind === 'professional_out_of_scope' &&
      (reference.kind === 'reference_reviewable' ||
        (reference.kind === 'decision' && reference.outcome !== 'skip'));
    if (isFalseScope) {
      counts.falseScopeExclusions += 1;
      if ('critical' in reference && reference.critical) {
        counts.criticalFalseScopeExclusions += 1;
      }
    }
    if (
      row?.kind === 'professional_out_of_scope' &&
      (reference.kind !== 'reference_out_of_scope' ||
        row.proof.rule !== reference.rule)
    ) {
      counts.unsupportedDefinitiveExclusions += 1;
    }
    if (
      row?.kind === 'decision' &&
      outcome === 'skip' &&
      (reference.kind !== 'decision' ||
        row.decision.hardConflict?.constraintId !==
          reference.expectedHardRuleId)
    ) {
      counts.unsupportedDefinitiveExclusions += 1;
    }

    if (telemetry) {
      counts.modelCalls += telemetry.modelCalls;
      counts.scriptStarts += telemetry.scriptStarts;
      if (telemetry.scriptStarts === 1 && telemetry.rawOutcome === null) {
        counts.rawCategoriesMissing += 1;
      }
      if (telemetry.completion !== 'none') {
        schemaComplete += 1;
        schemaValid += Number(telemetry.completion === 'schema_valid');
      }
      if (telemetry.modelCalls > 0) {
        for (const key of usageKeySchema.options) {
          const value = telemetry.usage[key];
          if (value === null) {
            usage[key].unknownCalls += 1;
          } else {
            usage[key].totalKnown += value;
          }
        }
      }
    }

    const uniqueRecognized = scoreTechnical(counts, opinion, row);
    if ('critical' in reference && reference.critical) {
      scoreSemanticStage(
        criticalLanguageEligibility.raw,
        telemetry?.rawLanguages ?? [],
        telemetry?.rawEligibility ?? [],
        opinion,
      );
      if (row?.kind === 'decision') {
        scoreSemanticStage(
          criticalLanguageEligibility.accepted,
          row.decision.languages,
          row.decision.eligibility,
          opinion,
        );
      }
    }
    if (reference.kind === 'decision') {
      matrix[reference.outcome][outcome] += 1;
      counts.decisionReferenceCases += 1;
      if (outcome === 'worth_exploring') {
        finalWorthExploring += 1;
      }
      if (reference.outcome === 'worth_exploring') {
        referenceWorthExploring += 1;
      }
      if (row?.kind === 'decision') {
        completedDecisions += 1;
      } else {
        complete = false;
      }
      if (reference.outcome !== 'skip') {
        reviewableDecisions += 1;
        if (reference.critical && outcome === 'skip') {
          counts.criticalFalseSkips += 1;
        }
        if (telemetry?.scriptStarts === 1) {
          eligibleScripts += 1;
          rawSkips += Number(telemetry.rawOutcome === 'skip');
          missingRawFromReviewableScripts += Number(
            telemetry.rawOutcome === null,
          );
        }
      }
      if (reference.measureTechnical) {
        measured += reference.technical.length;
        recognized += uniqueRecognized;
      }
    } else {
      counts.scopeReferenceCases += 1;
      if (reference.kind === 'reference_reviewable') {
        scopeReviewable += 1;
        falseScopeCompanion += Number(isFalseScope);
        complete = complete && row?.kind === 'decision';
      } else {
        complete =
          complete &&
          row?.kind === 'professional_out_of_scope' &&
          row.proof.rule === reference.rule;
      }
    }
  }

  counts.reviewableAfterScope = counts.validCases - counts.professionalRemovals;
  const {
    schemaVersion,
    cohort,
    revision,
    profileIdentity,
    inputsHash,
    scriptsHash,
  } = trace.data;
  return {
    kind: 'ok',
    value: {
      schemaVersion,
      mode: 'offline_scripted',
      cohort,
      revision,
      profileIdentity,
      inputsHash,
      scriptsHash,
      labelsHash: hashIngestionJson(references.data),
      adjudicationHash: hashIngestionJson(oracleDocument.data),
      instructionVersion: 'early-m3-screening-v1',
      screeningContractVersion: 1,
      model: 'jobscout-scripted-v1',
      matrix,
      counts,
      usage,
      criticalLanguageEligibility,
      complete,
      metrics: {
        finalFalseSkip: ratio(
          matrix.worth_exploring.skip + matrix.maybe.skip,
          reviewableDecisions,
        ),
        worthExploringPrecision: ratio(
          matrix.worth_exploring.worth_exploring,
          finalWorthExploring,
        ),
        worthExploringRecall: ratio(
          matrix.worth_exploring.worth_exploring,
          referenceWorthExploring,
        ),
        rawFalseSkip: ratio(rawSkips, eligibleScripts),
        rawFalseSkipUpperBound: ratio(
          rawSkips + missingRawFromReviewableScripts,
          eligibleScripts,
        ),
        technicalRecognition: ratio(recognized, measured),
        completedResponseSchemaValidity: ratio(schemaValid, schemaComplete),
        falseProfessionalScopeExclusion: ratio(
          falseScopeCompanion,
          scopeReviewable,
        ),
        completionCoverage: ratio(
          completedDecisions,
          counts.decisionReferenceCases,
        ),
      },
    },
  };
}
