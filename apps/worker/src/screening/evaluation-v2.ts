import { z } from 'zod';
import {
  buildScreeningRequestV2,
  runScriptedScreeningV2,
  screeningInstructionVersionV2,
  screeningModelV2,
  screeningScriptV2Schema,
  screeningTelemetrySchema,
  type ScreeningScriptV2,
} from '@job-scout/agent';
import {
  candidateProfileSchema,
  canonicalIngestionJson,
  screeningDecisionV2Schema,
  screeningId,
  screeningProblemSchema,
  type CandidateProfileV1,
  type Result,
  type ScreeningDecisionV2,
} from '@job-scout/core';
import {
  caseRows,
  catalogProblem,
  evaluationCatalogHeader,
  evaluationInputsSchema,
  plainDocument,
  type EvaluationAdjudicationV1,
  type EvaluationInputsV1,
  type EvaluationLabelsV1,
} from './evaluation-catalog-contracts.ts';
import { executeOfflineEvaluation } from './evaluation-execution.ts';
import {
  runIdentity,
  type EvaluationCaseResult,
  type EvaluationRunV1,
  type EvaluationTime,
  type OfflineEvaluationReportV1,
} from './evaluation-result-contracts.ts';
import { scoreEvaluationTrace } from './evaluation-scoring.ts';

type EvaluationScriptsV2 = Pick<EvaluationInputsV1, 'cohort' | 'revision'> & {
  schemaVersion: 2;
  cases: readonly { caseId: string; script: ScreeningScriptV2 }[];
};
type DecisionRow = Extract<EvaluationCaseResult, { kind: 'decision' }>;
type EvaluationCaseResultV2 =
  | (Omit<DecisionRow, 'decision'> & { decision: ScreeningDecisionV2 })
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
  | 'instructionVersion'
  | 'model'
  | 'counts'
> & {
  schemaVersion: 2;
  screeningContractVersion: 2;
  instructionVersion: typeof screeningInstructionVersionV2;
  model: typeof screeningModelV2;
  counts: OfflineEvaluationReportV1['counts'] & {
    referenceRelevantRecommended: number;
    referenceIrrelevantMaybe: number;
    acceptedSkips: number;
    suggestedInspection: number;
    unresolved: number;
  };
};

const header = { ...evaluationCatalogHeader, schemaVersion: z.literal(2) };
const scriptsSchema = plainDocument(
  z.strictObject({
    ...header,
    cases: caseRows(
      z.strictObject({ caseId: screeningId, script: screeningScriptV2Schema }),
    ),
  }),
);

const runSchema = plainDocument(
  z
    .strictObject({
      ...header,
      ...runIdentity,
      cases: caseRows(
        z.discriminatedUnion('kind', [
          z.strictObject({
            caseId: screeningId,
            kind: z.literal('decision'),
            decision: screeningDecisionV2Schema,
            telemetry: screeningTelemetrySchema.refine(
              (value) =>
                value.modelCalls === 1 &&
                value.scriptStarts === 1 &&
                value.capturedRequestHash !== null &&
                value.completion === 'schema_valid' &&
                value.cleanup === 'closed',
            ),
          }),
          z.strictObject({
            caseId: screeningId,
            kind: z.literal(['pending', 'deferred', 'failed', 'refused']),
            problem: screeningProblemSchema,
            telemetry: screeningTelemetrySchema.nullable(),
          }),
        ]),
      ),
    })
    .refine(({ cases, profileIdentity }) =>
      cases.every(
        (row) =>
          row.kind !== 'decision' ||
          (row.telemetry.rawOutcome === row.decision.outcome &&
            canonicalIngestionJson(row.decision.basis.profile) ===
              canonicalIngestionJson(profileIdentity)),
      ),
    ),
);

export async function executeScreeningEvaluationV2(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  scripts: EvaluationScriptsV2,
  time: EvaluationTime,
): Promise<Result<EvaluationRunV2>> {
  const checkedProfile = candidateProfileSchema.safeParse(profile);
  const checkedInputs = evaluationInputsSchema.safeParse(inputs);
  const checkedScripts = scriptsSchema.safeParse(scripts);
  if (
    !checkedProfile.success ||
    !checkedInputs.success ||
    !checkedScripts.success
  ) {
    return catalogProblem();
  }
  return executeOfflineEvaluation<2, ScreeningScriptV2, ScreeningDecisionV2>(
    checkedProfile.data,
    checkedInputs.data,
    checkedScripts.data,
    time,
    {
      prepare(basis, script) {
        const request = buildScreeningRequestV2(basis);
        if (request.kind !== 'ok') {
          return request;
        }
        return {
          kind: 'ok',
          value: (budget) =>
            runScriptedScreeningV2({
              ...budget,
              basis,
              request: request.value,
              script,
            }),
        };
      },
    },
  );
}

export function scoreScreeningEvaluationV2(
  run: unknown,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV2> {
  const checked = runSchema.safeParse(run);
  if (!checked.success) {
    return catalogProblem();
  }
  const score = scoreEvaluationTrace(checked.data, labels, adjudication);
  if (score.kind !== 'ok') {
    return score;
  }
  const { counts, matrix } = score.value;
  const acceptedSkips = checked.data.cases.filter(
    (row) => row.kind === 'decision' && row.decision.outcome === 'skip',
  ).length;
  return {
    kind: 'ok',
    value: {
      ...score.value,
      schemaVersion: 2,
      screeningContractVersion: 2,
      model: screeningModelV2,
      instructionVersion: screeningInstructionVersionV2,
      counts: {
        ...counts,
        referenceRelevantRecommended: matrix.worth_exploring.worth_exploring,
        referenceIrrelevantMaybe: matrix.skip.maybe,
        acceptedSkips,
        suggestedInspection: counts.acceptedDecisions - acceptedSkips,
        unresolved: counts.validCases - counts.acceptedDecisions,
      },
    },
  };
}
