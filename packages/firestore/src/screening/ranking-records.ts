import {
  canonicalIngestionJson,
  hashIngestionJson,
  rankingAnalysisIdentitySchema,
  rankingVersion,
  type RankingAttempt,
  type RankingIdentity,
  rankingAttemptSchema as attemptShape,
  rankingWorkSchema as workShape,
  type RankingWorkRow,
} from '@job-scout/core';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';
import type { ScreeningStorage } from './repository-storage.ts';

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

export function rankingRecordAccess(
  storage: ScreeningStorage,
  enabled: boolean,
) {
  const {
    namespace,
    storeIdentity,
    documents: { workRef, attemptRef },
  } = storage;
  const keyOf = (identity: RankingIdentity) =>
    hashIngestionJson([namespace, rankingVersion, identity]);

  function validIdentity(identity: RankingIdentity) {
    return (
      enabled &&
      rankingAnalysisIdentitySchema.safeParse(identity).success &&
      identity.datasetId === storeIdentity.datasetId
    );
  }

  function saveWork(
    tx: ScreeningTransaction,
    key: string,
    row: RankingWorkRow,
  ) {
    if (!rankingWorkSchema.safeParse(row).success) {
      refuse('invalid_ranking_work');
    }
    tx.put(workRef(key), row);
  }

  function saveAttempt(tx: ScreeningTransaction, attempt: RankingAttempt) {
    if (!rankingAttemptSchema.safeParse(attempt).success) {
      refuse('invalid_ranking_attempt');
    }
    tx.put(attemptRef(attempt.id), attempt);
  }

  type Reader = Pick<ScreeningTransaction, 'get'>;
  async function readWork(tx: Reader, key: string) {
    const row = documentValue(await tx.get(workRef(key)), rankingWorkSchema);
    if (!row || keyOf(row.identity) !== key || !validIdentity(row.identity)) {
      refuse('work_unavailable');
    }
    return row;
  }

  async function readAttempt(tx: Reader, id: string) {
    const attempt = documentValue(
      await tx.get(attemptRef(id)),
      rankingAttemptSchema,
    );
    if (attempt?.id !== id) {
      refuse('attempt_unavailable');
    }
    return attempt;
  }

  function matchesRow(
    row: RankingWorkRow,
    attempt: RankingAttempt,
    index = attempt.ordinal - 1,
  ) {
    const entry = row.participations[index];
    return (
      attempt.workKey === keyOf(row.identity) &&
      attempt.identityDigest === hashIngestionJson(row.identity) &&
      attempt.request.descriptorSha256 === row.identity.descriptorSha256 &&
      entry?.attemptId === attempt.id &&
      entry.ordinal === attempt.ordinal &&
      entry.logicalCommandId === attempt.logicalCommandId &&
      (attempt.state === 'settled') === (entry.disposition !== undefined) &&
      (entry.observation ? hashIngestionJson(entry.observation) : undefined) ===
        attempt.observationDigest &&
      (entry.disposition !== 'accepted' ||
        (attempt.receipt?.terminal === 'verified' &&
          attempt.receipt.completion === 'evidenced' &&
          attempt.receipt.disposition === 'completed' &&
          attempt.receipt.delivery === 'responded' &&
          attempt.receipt.envelope === 'attributable' &&
          !!attempt.receipt.receiptDigest &&
          attempt.metering?.kind === 'reliable'))
    );
  }

  return {
    keyOf,
    validIdentity,
    readWork,
    readAttempt,
    saveWork,
    saveAttempt,
    matchesRow,
  };
}
