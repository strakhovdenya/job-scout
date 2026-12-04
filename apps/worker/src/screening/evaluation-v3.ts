import type {
  CandidateProfileV1,
  Result,
  ScreeningBasisIdentityV1,
  ScreeningCriticalClaimV3,
  ScreeningOutcome,
} from '@job-scout/core';
import type {
  DecodedScreeningResponseV3,
  ScreeningReplyV3,
} from '@job-scout/agent';
import type {
  EvaluationAdjudicationV1,
  EvaluationInputsV1,
  EvaluationLabelsV1,
} from './evaluation-catalog-contracts.ts';
import type { EvaluationTime, Ratio } from './evaluation-result-contracts.ts';

type CompletionEvidence =
  | {
      readonly kind: 'evidenced_generation_failure';
      readonly status: 400;
      readonly code: 'json_validate_failed';
    }
  | { readonly kind: 'status_only'; readonly status: 400 }
  | { readonly kind: 'timeout' | 'transport_failure' };

export interface EvaluationGroupV3 {
  readonly caseIds: readonly string[];
  readonly reply: ScreeningReplyV3 | CompletionEvidence;
}

type Observation = DecodedScreeningResponseV3['observations'][number];
type Disposition =
  | 'completed'
  | 'generation_failed'
  | 'unproven_completion'
  | 'refused'
  | 'timeout'
  | 'transport_failure';
type FinalColumn =
  ScreeningOutcome | 'pending' | 'deferred' | 'failed' | 'refused' | 'missing';

export interface EvaluationAttemptV3 {
  readonly attemptId: string;
  readonly disposition: Disposition;
  readonly completion: 'evidenced' | 'unproven';
  readonly envelope: 'attributable' | 'unsafe' | null;
  readonly generationEvidence?: Extract<
    CompletionEvidence,
    { kind: 'evidenced_generation_failure' }
  >;
  readonly participants: readonly (Observation & {
    readonly caseId: string;
    readonly admittedBasis: ScreeningBasisIdentityV1;
  })[];
}

export interface EvaluationTraceV3 {
  readonly schemaVersion: 3;
  readonly mode: 'offline_scripted';
  readonly cohort: EvaluationInputsV1['cohort'];
  readonly revision: string;
  readonly cases: readonly {
    readonly caseId: string;
    readonly disposition: FinalColumn;
  }[];
  readonly attempts: readonly EvaluationAttemptV3[];
}

export interface EvaluationAdjudicationV3 extends Omit<
  EvaluationAdjudicationV1,
  'schemaVersion' | 'cases'
> {
  readonly schemaVersion: 3;
  readonly cases: readonly (EvaluationAdjudicationV1['cases'][number] & {
    readonly criticalFacts: readonly {
      readonly actual: ScreeningCriticalClaimV3;
      readonly verdict: 'supported' | 'fabricated';
    }[];
    readonly omissions: readonly {
      readonly ref: string;
      readonly kind: ScreeningCriticalClaimV3['kind'];
    }[];
    readonly links: readonly {
      readonly index: number;
      readonly verdict: 'supported' | 'immaterial';
    }[];
  })[];
}

type Metric =
  | 'completedResponseSchemaValidity'
  | 'itemPresence'
  | 'itemStructuralValidity'
  | 'finalAcceptance'
  | 'rawFalseSkip'
  | 'rawFalseSkipUpperBound'
  | 'finalFalseSkip'
  | 'worthExploringPrecision'
  | 'worthExploringRecall'
  | 'technicalRecognition'
  | 'semanticSupport';

export interface EvaluationScoreV3 {
  readonly mode: 'offline_scripted';
  readonly qualification: 'not_evaluated';
  readonly counts: {
    readonly attempts: number;
    readonly completedResponses: number;
    readonly completeResponses: number;
    readonly expectedParticipants: number;
    readonly presentParticipants: number;
    readonly structurallyValidParticipants: number;
    readonly groundedParticipants: number;
    readonly rawCategoriesMissing: number;
    readonly criticalFalseSkips: number;
    readonly acceptedSkips: number;
    readonly suggestedInspection: number;
    readonly referenceRelevantRecommended: number;
    readonly referenceIrrelevantMaybe: number;
    readonly unresolved: number;
  };
  readonly attemptsByDisposition: Readonly<Record<Disposition, number>>;
  readonly metrics: Readonly<Record<Metric, Ratio>>;
  readonly gates: Readonly<
    Record<string, 'pass' | 'fail' | 'undefined' | 'inconclusive'>
  >;
  readonly matrix: Readonly<
    Record<ScreeningOutcome, Readonly<Record<FinalColumn, number>>>
  >;
  readonly cases: readonly {
    readonly caseId: string;
    readonly firstAttempt: {
      readonly attemptId: string;
      readonly disposition: Disposition;
      readonly rawOutcome: ScreeningOutcome | null;
    } | null;
    readonly final: FinalColumn;
  }[];
  readonly criticalFacts: {
    readonly rawInventions: number;
    readonly finalInventions: number;
    readonly materialOmissions: number;
  };
}

export function executeScreeningEvaluationV3(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  groups: readonly EvaluationGroupV3[],
  time: EvaluationTime,
): Promise<Result<EvaluationTraceV3>>;
export function executeScreeningEvaluationV3(): never {
  throw new Error('V3 evaluation execution is unimplemented');
}

export function scoreScreeningEvaluationV3(
  trace: unknown,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV3,
): Result<EvaluationScoreV3>;
export function scoreScreeningEvaluationV3(): never {
  throw new Error('V3 evaluation scoring is unimplemented');
}
