import type {
  DurableEvaluationAdjudicationV3,
  DurableEvaluationLabelsV3,
  DurableScreeningScoreV3,
  DurableScreeningTraceV3,
} from './durable/contracts.ts';

export { executeDurableScreening as runDurableScreeningEvaluation } from './durable/execute.ts';
export { scoreDurableTrace as scoreDurableScreeningEvaluation } from './durable/trace.ts';
export type * from './durable/contracts.ts';

export function scoreDurableScreeningEvaluationV3(
  _trace: DurableScreeningTraceV3,
  _labels: DurableEvaluationLabelsV3,
  _adjudication: DurableEvaluationAdjudicationV3,
): DurableScreeningScoreV3 {
  throw new Error(
    'V3-B: independent physical and participant scoring is missing',
  );
}
