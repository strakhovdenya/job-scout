import { z } from 'zod';
import { screeningPhysicalReceiptV3Schema } from './screening/decision-storage-v3.ts';
import {
  rankingDecisionsRawScoreSchema,
  rankingDecisionsResultSchema,
} from './ranking-decisions.ts';

const receipt = screeningPhysicalReceiptV3Schema.shape;
export const rankingDecisionsReceiptSchema = z
  .strictObject({
    delivery: receipt.delivery,
    observedStart: receipt.observedStart,
    completion: receipt.completion,
    envelope: receipt.envelope,
    disposition: z.enum([
      'unsent',
      'transport_failure',
      'timeout',
      'refused',
      'provider_rejection',
      'completed',
      'unproven_completion',
    ]),
    terminal: receipt.terminal,
    status: receipt.status,
    metering: receipt.metering,
    receiptDigest: receipt.receiptDigest,
    retryAfterMs: receipt.retryAfterMs,
  })
  .refine((value) => {
    if (value.disposition === 'provider_rejection') {
      return (
        value.delivery === 'responded' &&
        value.observedStart &&
        value.completion === 'unproven' &&
        value.terminal !== 'verified'
      );
    }
    return screeningPhysicalReceiptV3Schema.safeParse({
      ...value,
      schemaVersion: 3,
    }).success;
  });

export const rankingDecisionsStoredObservationSchema = z
  .strictObject({
    expectedId: z.literal('p1'),
    attributable: z.boolean(),
    rawScore: rankingDecisionsRawScoreSchema.nullable(),
    disposition: z.enum(['valid', 'invalid_response']),
  })
  .refine(
    (value) =>
      value.attributable === (value.rawScore !== null) &&
      (value.disposition === 'invalid_response' || value.attributable),
  );
export const rankingDecisionsObservationSchema =
  rankingDecisionsStoredObservationSchema
    .safeExtend({
      result: rankingDecisionsResultSchema.nullable(),
    })
    .refine(
      ({ result, disposition, rawScore }) =>
        result === null ||
        (disposition === 'valid' && result.rawScore === rawScore),
    );
export type RankingDecisionsReceipt = z.output<
  typeof rankingDecisionsReceiptSchema
>;
export type RankingDecisionsObservation = z.output<
  typeof rankingDecisionsObservationSchema
>;
