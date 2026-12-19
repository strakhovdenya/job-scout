import { z } from 'zod';
import { canonicalIngestionJson } from './ingestion/canonical-json.ts';
import {
  rankingAttemptSchema,
  rankingProofSchema,
  rankingWorkSchema,
} from './ranking-evidence.ts';
import {
  rankingDecisionsAnalysisIdentitySchema,
  rankingDecisionsResultSchema,
  rankingDecisionsSpanFields,
  rankingDecisionsVersion,
  type RankingDecisionsIdentity,
  type RankingDecisionsSpanMap,
} from './ranking-decisions.ts';
import {
  rankingDecisionsReceiptSchema,
  rankingDecisionsStoredObservationSchema,
} from './ranking-decisions-evidence.ts';
import {
  rankingDecisionsRequestSchema,
  rankingDecisionsWitness,
  reconstructRankingDecisionsRequestV1,
} from './ranking-decisions-wire.ts';
const version = z.literal(rankingDecisionsVersion);
const span = z.strictObject(rankingDecisionsSpanFields);
const participating = rankingWorkSchema.shape.participations.element.safeExtend(
  {
    observation: rankingDecisionsStoredObservationSchema.optional(),
  },
);
export const decisionsWorkSchema = z
  .strictObject({
    ...rankingWorkSchema.shape,
    schemaVersion: version,
    identity: rankingDecisionsAnalysisIdentitySchema,
    // Firestore arrays cannot directly contain arrays.
    sentenceSpans: span.array().min(1).max(254),
    participations: participating.array().max(4),
    accepted: rankingDecisionsResultSchema.nullable(),
  })
  .refine((row) => {
    const { rankingInputText, ...metadata } = row;
    const spans = readSpans(row);
    const wire = verifyProjection(row.identity, rankingInputText, spans);
    const last = row.participations.at(-1);
    return (
      !!wire &&
      Buffer.byteLength(canonicalIngestionJson(metadata)) <= 10_240 &&
      Buffer.byteLength(canonicalIngestionJson(row)) <= 51_200 &&
      new Set(row.participations.map(({ attemptId }) => attemptId)).size ===
        row.participations.length &&
      row.participations.every(
        (entry, index) =>
          entry.ordinal === index + 1 &&
          (entry.disposition !== undefined ||
            index + 1 === row.participations.length) &&
          (entry.disposition !== 'accepted' ||
            (row.accepted !== null && entry === last)),
      ) &&
      (row.accepted === null ||
        (last?.disposition === 'accepted' &&
          last.observation?.disposition === 'valid' &&
          last.observation.rawScore === row.accepted.rawScore &&
          matchesExcerpt(row.accepted, spans)))
    );
  });

export const decisionsAttemptSchema = z
  .strictObject({
    ...rankingAttemptSchema.shape,
    schemaVersion: version,
    request: rankingDecisionsRequestSchema,
    receipt: rankingDecisionsReceiptSchema.optional(),
  })
  .refine(
    (attempt) =>
      (attempt.state === 'settled'
        ? !!attempt.receipt && !!attempt.metering
        : !attempt.receipt && !attempt.metering) &&
      (attempt.state !== 'authorized' ||
        (attempt.authorizationUntilMs !== undefined &&
          attempt.authorizationUntilUtcMs !== undefined)) &&
      Buffer.byteLength(canonicalIngestionJson(attempt)) <= 4_096,
  );
export const decisionsProofSchema = rankingProofSchema.extend({
  schemaVersion: version,
});
export const decisionsParticipantSchema = z.strictObject({
  identity: rankingDecisionsAnalysisIdentitySchema,
  localId: z.literal('p1'),
});
export type DecisionsWorkRow = z.output<typeof decisionsWorkSchema>;
export type DecisionsAttempt = z.output<typeof decisionsAttemptSchema>;
export type DecisionsProof = z.output<typeof decisionsProofSchema>;

export function readSpans({
  sentenceSpans,
}: Pick<DecisionsWorkRow, 'sentenceSpans'>): RankingDecisionsSpanMap {
  return sentenceSpans.map(({ segment, start, end }) => [segment, start, end]);
}
export function storeSpans(spans: RankingDecisionsSpanMap) {
  return spans.map(([segment, start, end]) => ({ segment, start, end }));
}
export function verifyProjection(
  identity: RankingDecisionsIdentity,
  input: string,
  spans: RankingDecisionsSpanMap,
) {
  const wire = reconstructRankingDecisionsRequestV1(input, spans);
  if (
    wire?.inputSha256 !== identity.inputSha256 ||
    wire.spanMapSha256 !== identity.spanMapSha256
  ) {
    return null;
  }
  const { providerProjectId, model, endpoint } = identity;
  return {
    request: rankingDecisionsWitness(wire, {
      providerProjectId,
      model,
      endpoint,
    }),
    charge: wire.charge,
  };
}
export function matchesExcerpt(
  { excerpt }: z.output<typeof rankingDecisionsResultSchema>,
  spans: RankingDecisionsSpanMap,
) {
  return (
    !('span' in excerpt) ||
    JSON.stringify(excerpt.span) ===
      JSON.stringify(
        spans[Number(excerpt.choice.slice('sentence_'.length)) - 1],
      )
  );
}
