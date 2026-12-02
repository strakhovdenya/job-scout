import type { ScreeningScriptV2 } from '@job-scout/agent';
import type {
  CandidateProfileV1,
  Result,
  ScreeningDecisionV2,
} from '@job-scout/core';
import type {
  EvaluationAdjudicationV1,
  EvaluationInputsV1,
  EvaluationLabelsV1,
} from './evaluation-catalog-contracts.ts';
import type {
  EvaluationCaseResult,
  EvaluationRunV1,
  EvaluationTime,
  OfflineEvaluationReportV1,
} from './evaluation-result-contracts.ts';

type EvaluationScriptsV2 = Omit<
  EvaluationInputsV1,
  'schemaVersion' | 'asOf' | 'cases'
> & {
  schemaVersion: 2;
  cases: readonly { caseId: string; script: ScreeningScriptV2 }[];
};

type DecisionRowV1 = Extract<EvaluationCaseResult, { kind: 'decision' }>;
type EvaluationCaseResultV2 =
  | (Omit<DecisionRowV1, 'decision'> & { decision: ScreeningDecisionV2 })
  | Exclude<
      EvaluationCaseResult,
      { kind: 'decision' | 'professional_out_of_scope' }
    >;

type EvaluationRunV2 = Omit<EvaluationRunV1, 'schemaVersion' | 'cases'> & {
  schemaVersion: 2;
  cases: readonly EvaluationCaseResultV2[];
};

type OfflineEvaluationReportV2 = Omit<
  OfflineEvaluationReportV1,
  | 'schemaVersion'
  | 'screeningContractVersion'
  | 'model'
  | 'instructionVersion'
  | 'counts'
> & {
  schemaVersion: 2;
  screeningContractVersion: 2;
  model: string;
  instructionVersion: string;
  counts: OfflineEvaluationReportV1['counts'] & {
    referenceRelevantRecommended: number;
    referenceIrrelevantMaybe: number;
    acceptedSkips: number;
    suggestedInspection: number;
    unresolved: number;
  };
};

export function executeScreeningEvaluationV2(
  _profile: CandidateProfileV1,
  _inputs: EvaluationInputsV1,
  _scripts: EvaluationScriptsV2,
  _time: EvaluationTime,
): Promise<Result<EvaluationRunV2>> {
  throw new Error('A2 Session 1 scaffold');
}

export function scoreScreeningEvaluationV2(
  _run: unknown,
  _labels: EvaluationLabelsV1,
  _adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV2> {
  throw new Error('A2 Session 1 scaffold');
}
