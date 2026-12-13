import {
  executeDurableScreening,
  withEvaluationRepository,
} from './durable/execute.ts';
import type {
  DurableScreeningCommand,
  DurableScreeningCommandV3,
  DurableScreeningEffects,
  DurableScreeningRun,
  DurableScreeningRunV3,
} from './durable/contracts.ts';
import {
  admitRanking,
  executeRankingCampaign,
  type RankingRun,
} from './ranking-evaluation.ts';
import type {
  RankingCommand,
  RankingEffects,
} from './ranking-evaluation-contracts.ts';

type Invocation =
  | [RankingCommand, RankingEffects]
  | [DurableScreeningCommand, DurableScreeningEffects];

function isRankingInvocation(
  args: Invocation,
): args is [RankingCommand, RankingEffects] {
  const [command] = args;
  return (
    Object.getOwnPropertyDescriptor(command.manifest, 'schemaVersion')
      ?.value === 'ranking-v1'
  );
}

export function runDurableScreeningEvaluation(
  command: RankingCommand,
  effects: RankingEffects,
): Promise<RankingRun>;
export function runDurableScreeningEvaluation(
  command: DurableScreeningCommandV3,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRunV3>;
export function runDurableScreeningEvaluation(
  command: DurableScreeningCommand,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRun>;
export function runDurableScreeningEvaluation(
  ...args: Invocation
): Promise<RankingRun | DurableScreeningRun | DurableScreeningRunV3> {
  if (isRankingInvocation(args)) {
    const [command, effects] = args;
    return withEvaluationRepository(
      () => admitRanking(command, effects),
      effects,
      (admission, repository, lease) =>
        executeRankingCampaign(admission, repository, lease, effects),
    );
  }
  return executeDurableScreening(...args);
}

export { scoreDurableTrace as scoreDurableScreeningEvaluation } from './durable/trace.ts';
export { scoreDurableScreeningEvaluationV3 } from './durable/scoring-v3.ts';
export { scoreRankingEvaluationV1 } from './ranking-scoring.ts';
export type * from './durable/contracts.ts';
