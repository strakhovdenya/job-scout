import {
  canonicalIngestionJson,
  hashIngestionJson,
  readSpans,
  verifyProjection,
  type DecisionsWorkRow,
  type DecisionsAttempt,
} from '@job-scout/core';
import { same } from './repository-storage.ts';

export {
  decisionsAttemptSchema,
  decisionsParticipantSchema,
  decisionsProofSchema,
  decisionsWorkSchema,
  matchesExcerpt,
  readSpans,
  storeSpans,
  verifyProjection,
  type DecisionsAttempt,
  type DecisionsProof,
  type DecisionsWorkRow,
} from '@job-scout/core';

export function decisionsHeadroom(row: DecisionsWorkRow) {
  const { rankingInputText: _message, ...metadata } = row;
  const next = {
    ordinal: 4,
    attemptId: 'f'.repeat(64),
    logicalCommandId: 'x'.repeat(128),
    localId: 'p1',
    disposition: 'unresolved',
    observation: {
      expectedId: 'p1',
      attributable: true,
      rawScore: 4.999999999999999,
      disposition: 'invalid_response',
    },
  };
  const projected = {
    ...metadata,
    nextEligibleAtMs: Number.MAX_SAFE_INTEGER,
    accepted: {
      id: 'p1',
      rawScore: next.observation.rawScore,
      priority: 99.99999999999999,
      technical: 'uncertain',
      eligibility: 'no_conflict',
      reason: 'eligibility_unknown',
      excerpt: { choice: 'sentence_254', span: [256, 65_535, 65_536] },
    },
    participations: Array.from({ length: 4 }, () => next),
  };
  return Buffer.byteLength(canonicalIngestionJson(projected)) <= 10_240;
}

export function decisionsAttemptMatches(
  row: DecisionsWorkRow,
  attempt: DecisionsAttempt,
) {
  const entry = row.participations[attempt.ordinal - 1];
  return (
    attempt.identityDigest === hashIngestionJson(row.identity) &&
    same(
      attempt.request,
      verifyProjection(row.identity, row.rankingInputText, readSpans(row))
        ?.request ?? null,
    ) &&
    entry?.attemptId === attempt.id &&
    entry.logicalCommandId === attempt.logicalCommandId &&
    (attempt.state === 'settled') === (entry.disposition !== undefined) &&
    decisionsObservationDigest(entry, row.accepted) ===
      attempt.observationDigest &&
    (entry.disposition !== 'accepted' ||
      (attempt.receipt?.disposition === 'completed' &&
        attempt.receipt.delivery === 'responded' &&
        attempt.receipt.terminal === 'verified' &&
        attempt.receipt.completion === 'evidenced' &&
        attempt.receipt.envelope === 'attributable' &&
        !!attempt.receipt.receiptDigest))
  );
}

export function decisionsObservationDigest(
  entry: Pick<
    DecisionsWorkRow['participations'][number],
    'disposition' | 'observation'
  >,
  accepted: DecisionsWorkRow['accepted'],
): string | undefined {
  if (entry.disposition === 'accepted') {
    return hashIngestionJson([
      entry.disposition,
      entry.observation ?? null,
      accepted,
    ]);
  }
  return entry.observation ? hashIngestionJson(entry.observation) : undefined;
}
