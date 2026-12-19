import { z } from 'zod';
import { hashIngestionJson } from './ingestion/canonical-json.ts';
import { screeningHash } from './screening/candidate-profile.ts';
import {
  rankingDecisionsMeterFields,
  rankingDecisionsModel,
  rankingDecisionsPinFields,
  rankingDecisionsPins,
  rankingDecisionsSha256,
  readRankingDecisionsProjection,
  type RankingDecisionsMeterBinding,
  type RankingDecisionsSpanMap,
} from './ranking-decisions.ts';
import { rankingDecisionsTemplate } from './ranking-decisions-template.ts';

export const rankingDecisionsBodyLimit = 64 * 1024;
const framingUnits = 5 * 50 + 512;
export const rankingDecisionsInputLimit =
  rankingDecisionsBodyLimit + framingUnits;

export const rankingDecisionsRequestSchema = z.strictObject({
  ...rankingDecisionsPinFields,
  ...rankingDecisionsMeterFields,
  inputSha256: screeningHash,
  spanMapSha256: screeningHash,
  bodySha256: screeningHash,
  bodyBytes: z.int().positive().max(rankingDecisionsBodyLimit),
});
export type RankingDecisionsRequest = z.output<
  typeof rankingDecisionsRequestSchema
>;

export function reconstructRankingDecisionsRequestV1(
  input: string,
  spanMap: RankingDecisionsSpanMap,
) {
  const segments = readRankingDecisionsProjection(input, spanMap);
  if (!segments) {
    return null;
  }
  const criteria: Record<string, string> = {};
  for (const [index, [segmentIndex, start, end]] of spanMap.entries()) {
    const segment = segments[segmentIndex];
    if (!segment) {
      return null;
    }
    criteria['sentence_' + String(index + 1)] = segment.text.slice(start, end);
  }
  const evidence = rankingDecisionsTemplate['p1-evidence'];
  const questions = {
    ...rankingDecisionsTemplate,
    'p1-evidence': {
      ...evidence,
      criteria: { ...criteria, ...evidence.criteria },
    },
  };
  const body = JSON.stringify({
    model: rankingDecisionsModel,
    input,
    questions,
  });
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes > rankingDecisionsBodyLimit) {
    return null;
  }
  const inputTokens = bodyBytes + framingUnits;
  return {
    body,
    questions,
    bodyBytes,
    bodySha256: rankingDecisionsSha256(body),
    inputSha256: rankingDecisionsSha256(input),
    spanMapSha256: hashIngestionJson(spanMap),
    charge: {
      requests: 1,
      inputTokens,
      completionTokens: 0,
      combinedTokens: inputTokens,
    },
  };
}

export function rankingDecisionsWitness(
  wire: NonNullable<ReturnType<typeof reconstructRankingDecisionsRequestV1>>,
  meterBinding: RankingDecisionsMeterBinding,
): RankingDecisionsRequest {
  const { bodyBytes, bodySha256, inputSha256, spanMapSha256 } = wire;
  return {
    ...rankingDecisionsPins,
    ...meterBinding,
    bodyBytes,
    bodySha256,
    inputSha256,
    spanMapSha256,
  };
}
