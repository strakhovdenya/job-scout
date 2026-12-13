import {
  canonicalIngestionJson,
  rankingAttemptSchema as attemptShape,
  rankingWorkSchema as workShape,
  type RankingWorkRow,
} from '@job-scout/core';
import { refuse } from './transactions.ts';

export {
  rankingParticipantSchema,
  rankingProofSchema,
  rankingReceiptSchema,
  rankingRequestSchema,
  rankingSettlementObservationSchema,
  validRankingInput,
  type RankingAttempt,
  type RankingProof,
  type RankingWorkRow,
} from '@job-scout/core';

function bytes(value: unknown): number {
  return Buffer.byteLength(canonicalIngestionJson(value), 'utf8');
}

export const rankingWorkSchema = workShape.refine((row) => {
  const { rankingInputText: _message, ...metadata } = row;
  return bytes(metadata) <= 10_240 && bytes(row) <= 51_200;
});
export const rankingAttemptSchema = attemptShape.refine(
  (attempt) => bytes(attempt) <= 4_096,
);

export function verifyRankingHeadroom(row: RankingWorkRow) {
  const { rankingInputText: _message, ...metadata } = row;
  const remaining = Array.from(
    { length: 4 - row.participations.length },
    () => ({
      ordinal: 4,
      attemptId: 'f'.repeat(64),
      logicalCommandId: 'x'.repeat(128),
      localId: 'p1',
      disposition: 'unresolved',
      observation: {
        expectedId: 'p1',
        attributable: true,
        rawScore: 100,
        disposition: 'invalid_response',
        reason: '"'.repeat(512),
      },
    }),
  );
  const projected = {
    ...metadata,
    nextEligibleAtMs: Number.MAX_SAFE_INTEGER,
    accepted: { attemptId: 'f'.repeat(64), score: 100 },
    participations: [...metadata.participations, ...remaining],
  };
  if (bytes(projected) > 10_240) {
    refuse('storage_limit');
  }
}
