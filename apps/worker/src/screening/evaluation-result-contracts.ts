import { z } from 'zod';
import {
  screeningTelemetrySchema,
  type ScreeningTelemetry,
} from '@job-scout/agent';
import {
  candidateProfileIdentitySchema,
  screeningDecisionSchema,
  screeningHash,
  screeningId,
  screeningInt,
  screeningOutcomeSchema,
  screeningProblemSchema,
  screeningScopeProofSchema,
  type CandidateProfileIdentityV1,
  type Id,
  type Problem,
  type SafeInt,
  type ScopeProof,
  type ScreeningDecisionV1,
  type ScreeningOutcome,
  type Sha256,
} from '@job-scout/core';
import {
  caseRows,
  evaluationCatalogHeader,
  plainDocument,
  type CatalogHeader,
} from './evaluation-catalog-contracts.ts';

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
  cohort: CatalogHeader['cohort'];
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
export const runIdentity = {
  profileIdentity: candidateProfileIdentitySchema,
  inputsHash: screeningHash,
  scriptsHash: screeningHash,
};
export const evaluationRunSchema = plainDocument(
  z.strictObject({
    ...evaluationCatalogHeader,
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
export const usageKeySchema = z.enum(['input', 'generation', 'reasoning']);
const semanticCountSchema = z.strictObject({
  inventedLanguage: screeningInt,
  inventedEligibility: screeningInt,
  unadjudicatedLanguage: screeningInt,
  unadjudicatedEligibility: screeningInt,
});
export const offlineEvaluationReportSchema = plainDocument(
  z.strictObject({
    ...evaluationCatalogHeader,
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
