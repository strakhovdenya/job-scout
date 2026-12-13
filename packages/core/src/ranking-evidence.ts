import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalIngestionJson } from './ingestion/canonical-json.ts';
import {
  safeScreeningText,
  screeningHash,
} from './screening/candidate-profile.ts';
import { screeningPhysicalReceiptV3Schema } from './screening/decision-storage-v3.ts';
import { screeningProjectedVacancySchema } from './screening/input.ts';
import {
  screeningBoundSchema,
  screeningMeterSettlementSchema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
} from './screening/quota.ts';
import {
  rankingAnalysisIdentitySchema,
  rankingInputContribution,
  rankingInputContributionLimit,
  rankingReasonSchema,
  rankingResultSchema,
  rankingScoreSchema,
  rankingVersion,
  safeRankingContent,
} from './ranking.ts';

const version = z.literal(rankingVersion);
const id = screeningQuotaIdSchema;
const localId = z.literal('p1');
const rankingWireInputSchema = z.strictObject({
  profile: z
    .string()
    .min(1)
    .refine(
      (text) =>
        safeScreeningText(text, true) &&
        !/[\r\ufeff]/u.test(text) &&
        safeRankingContent(text),
    ),
  profileRefs: z
    .string()
    .regex(
      /^(?:(?:direction|experience|rule):[a-z0-9][a-z0-9._-]{0,63}|skill:(?:[1-9]|[12][0-9]|3[0-2]))$/u,
    )
    .array()
    .max(144),
  vacancies: z.tuple([
    screeningProjectedVacancySchema.safeExtend({ id: localId }),
  ]),
});

export const rankingParticipantSchema = z.strictObject({
  identity: rankingAnalysisIdentitySchema,
  localId,
});
export const rankingRequestSchema = z.strictObject({
  captureSha256: screeningHash,
  captureBytes: z
    .int()
    .positive()
    .max(48 * 1024),
  bodySha256: screeningHash,
  bodyBytes: z
    .int()
    .positive()
    .max(64 * 1024),
  descriptorSha256: screeningHash,
});

const observationFields = {
  expectedId: localId,
  attributable: z.boolean(),
  rawScore: rankingScoreSchema.nullable(),
  disposition: z.enum(['valid', 'invalid_response']),
  reason: rankingReasonSchema.optional(),
};
export const rankingStoredObservationSchema = z
  .strictObject(observationFields)
  .refine(
    (item) =>
      (item.attributable || item.rawScore === null) &&
      (item.disposition === 'valid'
        ? item.attributable &&
          item.rawScore !== null &&
          item.reason !== undefined
        : item.reason === undefined),
  );
export const rankingSettlementObservationSchema = z
  .strictObject({
    ...observationFields,
    result: rankingResultSchema.nullable(),
  })
  .refine(
    (item) =>
      (item.attributable || item.rawScore === null) &&
      (item.result === null ||
        (item.attributable &&
          item.disposition === 'valid' &&
          item.rawScore === item.result.score &&
          (item.reason === undefined || item.reason === item.result.reason))) &&
      (item.disposition === 'valid'
        ? item.attributable &&
          item.rawScore !== null &&
          (item.result !== null || item.reason !== undefined)
        : item.reason === undefined),
  );

const participation = z.strictObject({
  attemptId: screeningHash,
  ordinal: z.int().min(1).max(4),
  logicalCommandId: id,
  localId,
  disposition: z.enum(['accepted', 'unresolved']).optional(),
  observation: rankingStoredObservationSchema.optional(),
});

const workShape = z.strictObject({
  schemaVersion: version,
  identity: rankingAnalysisIdentitySchema,
  rankingInputText: z.string().min(1).max(rankingInputContributionLimit),
  nextEligibleAtMs: screeningQuotaTimeSchema.nullable(),
  participations: participation.array().max(4),
  accepted: z
    .strictObject({ attemptId: screeningHash, score: rankingScoreSchema })
    .nullable(),
});
export const rankingWorkSchema = workShape.refine((row) => {
  const { rankingInputText } = row;
  const last = row.participations.at(-1);
  return (
    validRankingInput(rankingInputText, row.identity.inputSha256) &&
    new Set(row.participations.map(({ attemptId }) => attemptId)).size ===
      row.participations.length &&
    row.participations.every(
      (entry, index) =>
        entry.ordinal === index + 1 &&
        (entry.disposition !== undefined ||
          index + 1 === row.participations.length) &&
        (entry.disposition !== 'accepted' ||
          row.accepted?.attemptId === entry.attemptId),
    ) &&
    (row.accepted === null ||
      (last?.attemptId === row.accepted.attemptId &&
        last.disposition === 'accepted' &&
        last.observation?.disposition === 'valid' &&
        last.observation.rawScore === row.accepted.score))
  );
});

export function validRankingInput(text: string, inputSha256: string): boolean {
  if (
    !text.isWellFormed() ||
    rankingInputContribution(text) > rankingInputContributionLimit ||
    createHash('sha256').update(text, 'utf8').digest('hex') !== inputSha256
  ) {
    return false;
  }
  try {
    const value: unknown = JSON.parse(text);
    const parsed = rankingWireInputSchema.safeParse(value);
    return (
      parsed.success &&
      canonicalIngestionJson(value) === text &&
      safeRankingContent(canonicalIngestionJson(parsed.data.vacancies))
    );
  } catch {
    return false;
  }
}

export const rankingReceiptSchema = z
  .record(z.string(), z.unknown())
  .transform((fields, context) => {
    if (Object.hasOwn(fields, 'schemaVersion')) {
      context.addIssue({
        code: 'custom',
        message: 'Unexpected receipt version',
      });
      return z.NEVER;
    }
    const parsed = screeningPhysicalReceiptV3Schema.safeParse({
      ...fields,
      schemaVersion: 3,
    });
    if (!parsed.success) {
      context.addIssue({ code: 'custom', message: 'Invalid physical receipt' });
      return z.NEVER;
    }
    const { schemaVersion: _historical, ...receipt } = parsed.data;
    return receipt;
  });

export const rankingAttemptSchema = z
  .strictObject({
    schemaVersion: version,
    id: screeningHash,
    workKey: screeningHash,
    identityDigest: screeningHash,
    ordinal: z.int().min(1).max(4),
    logicalCommandId: id,
    ownerGeneration: z.int().positive(),
    scopeId: id,
    ledgerGeneration: id,
    meterFingerprint: screeningHash,
    charge: screeningBoundSchema,
    request: rankingRequestSchema,
    state: z.enum(['reserved', 'authorized', 'settled', 'abandoned']),
    authorizationUntilMs: z.int().nonnegative().optional(),
    authorizationUntilUtcMs: screeningQuotaTimeSchema.optional(),
    receipt: rankingReceiptSchema.optional(),
    metering: screeningMeterSettlementSchema.optional(),
    observationDigest: screeningHash.optional(),
  })
  .refine(
    (attempt) =>
      (attempt.state === 'settled'
        ? !!attempt.receipt && !!attempt.metering
        : !attempt.receipt && !attempt.metering) &&
      (attempt.state !== 'authorized' ||
        (attempt.authorizationUntilMs !== undefined &&
          attempt.authorizationUntilUtcMs !== undefined)),
  );

export const rankingProofSchema = z.strictObject({
  schemaVersion: version,
  transition: z.enum(['registered', 'reserved', 'authorized', 'settled']),
  workKey: screeningHash.optional(),
  attemptId: screeningHash.optional(),
  authorizationUntilMs: z.int().nonnegative().optional(),
  authorizationUntilUtcMs: screeningQuotaTimeSchema.optional(),
});

export type RankingWorkRow = z.output<typeof rankingWorkSchema>;
export type RankingAttempt = z.output<typeof rankingAttemptSchema>;
export type RankingProof = z.output<typeof rankingProofSchema>;
export type RankingRequestWitness = z.output<typeof rankingRequestSchema>;
export type RankingReceipt = z.output<typeof rankingReceiptSchema>;
export type RankingSettlementObservation = z.output<
  typeof rankingSettlementObservationSchema
>;
export type RankingIdentity = z.output<typeof rankingAnalysisIdentitySchema>;
