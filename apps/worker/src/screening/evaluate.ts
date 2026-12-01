import { z } from 'zod';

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

export const evaluationInputsSchema = z.custom<EvaluationInputsV1>(() => false);
export const evaluationScriptsSchema = z.custom<EvaluationScriptsV1>(
  () => false,
);
export const evaluationLabelsSchema = z.custom<EvaluationLabelsV1>(() => false);
export const evaluationAdjudicationSchema = z.custom<EvaluationAdjudicationV1>(
  () => false,
);
export const evaluationRunSchema = z.custom<EvaluationRunV1>(() => false);
export const offlineEvaluationReportSchema =
  z.custom<OfflineEvaluationReportV1>(() => false);
export function executeScreeningEvaluation(
  _profile: CandidateProfileV1,
  _inputs: EvaluationInputsV1,
  _scripts: EvaluationScriptsV1,
  _time: EvaluationTime,
): Promise<Result<EvaluationRunV1>> {
  return Promise.reject(new Error('not_implemented'));
}
export function scoreScreeningEvaluation(
  _run: EvaluationRunV1,
  _labels: EvaluationLabelsV1,
  _adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV1> {
  throw new Error('not_implemented');
}
