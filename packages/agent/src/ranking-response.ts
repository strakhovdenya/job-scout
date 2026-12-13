import {
  freezeScreeningData,
  rankingResultSchema,
  rankingScoreSchema,
  type RankingObservationV1,
} from '@job-scout/core';
import { z } from 'zod';
import { hasUnsafeKeys } from './screening-response-v3.ts';

const attributedObject = z.object({
  id: z.literal('p1'),
  score: z.unknown().optional(),
});

export function decodeRankingResponseV1(
  body: Uint8Array,
): RankingObservationV1 {
  const invalid = (
    attributable: boolean,
    rawScore: number | null,
  ): RankingObservationV1 =>
    freezeScreeningData({
      expectedId: 'p1',
      attributable,
      rawScore,
      result: null,
      disposition: 'invalid_response',
    });
  if (body.byteLength > 64 * 1024) {
    return invalid(false, null);
  }
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(body);
    if (hasUnsafeKeys(text)) {
      return invalid(false, null);
    }
    value = JSON.parse(text);
  } catch {
    return invalid(false, null);
  }
  const attribution = attributedObject.safeParse(value);
  if (!attribution.success) {
    return invalid(false, null);
  }
  const score = rankingScoreSchema.safeParse(attribution.data.score);
  const parsed = rankingResultSchema.safeParse(value);
  if (!parsed.success) {
    return invalid(true, score.data ?? null);
  }
  const result = { ...parsed.data, reason: parsed.data.reason.trim() };
  return freezeScreeningData({
    expectedId: 'p1',
    attributable: true,
    rawScore: result.score,
    result,
    disposition: 'valid',
  });
}
