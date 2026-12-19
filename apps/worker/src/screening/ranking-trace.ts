import {
  addScreeningCharge,
  completeScreeningCharge,
  emptyScreeningCharge,
  settleScreeningMeter,
  type RankingObservationV1,
  type ScreeningCharge,
  type ScreeningMeterSettlementV3,
} from '@job-scout/core';
import type { GroqRankingAttemptV1 } from '@job-scout/agent';
import type {
  RankingCaseReadback,
  RankingRequestWitness,
} from '@job-scout/firestore';
import type { UnrankedReason } from './ranking-opportunity.ts';

export interface TraceAttempt {
  readonly caseId: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly state:
    RankingCaseReadback['attempts'][number]['state'] | 'uncertain';
  readonly charge: ScreeningCharge;
  readonly logicalCommandId: string;
  readonly request: RankingRequestWitness;
  readonly responseSha256: string | null;
  readonly receipt: GroqRankingAttemptV1['receipt'] | null;
  readonly metering: ScreeningMeterSettlementV3 | null;
  readonly observation: RankingObservationV1 | null;
}

export function projectAttempts(
  row: RankingCaseReadback,
  caseId: string,
): TraceAttempt[] {
  return row.attempts.map(
    ({
      id,
      ordinal,
      state,
      charge,
      logicalCommandId,
      request,
      receipt,
      metering,
    }) => {
      const observed = row.participations[ordinal - 1]?.observation;
      const accepted = row.accepted?.attemptId === id;
      const observedReason = observed?.reason;
      const reason =
        observedReason === undefined ? {} : { reason: observedReason };
      const result =
        accepted && observed?.reason !== undefined && observed.rawScore !== null
          ? {
              id: 'p1' as const,
              score: observed.rawScore,
              reason: observed.reason,
            }
          : null;
      return {
        caseId,
        attemptId: id,
        ordinal,
        state,
        charge,
        logicalCommandId,
        request,
        responseSha256: receipt?.receiptDigest ?? null,
        receipt: receipt ?? null,
        metering: metering ?? null,
        observation: observed
          ? {
              expectedId: observed.expectedId,
              attributable: observed.attributable,
              rawScore: observed.rawScore,
              disposition: observed.disposition,
              ...reason,
              result,
            }
          : null,
      };
    },
  );
}

export function unconfirmedAttempt(
  binding: Pick<
    TraceAttempt,
    | 'caseId'
    | 'attemptId'
    | 'ordinal'
    | 'logicalCommandId'
    | 'request'
    | 'charge'
  >,
  response: GroqRankingAttemptV1 | null,
): TraceAttempt {
  const observed = response?.observation;
  const receipt =
    response?.receipt.delivery === 'unsent'
      ? null
      : (response?.receipt ?? null);
  const observation = observed?.result
    ? { ...observed, reason: observed.result.reason, result: null }
    : (observed ?? null);
  return {
    ...binding,
    state: 'uncertain',
    receipt,
    observation,
    responseSha256: receipt?.receiptDigest ?? null,
    metering: receipt
      ? settleScreeningMeter(
          binding.charge,
          receipt.metering,
          receipt.delivery,
          false,
        )
      : null,
  };
}

export function summarize(
  attempts: readonly (Pick<
    TraceAttempt,
    'attemptId' | 'ordinal' | 'charge' | 'metering'
  > & {
    receipt: Pick<
      NonNullable<TraceAttempt['receipt']>,
      'delivery' | 'observedStart' | 'metering'
    > | null;
  })[],
  sent: ReadonlySet<string>,
  accepted: number,
  caseCount: number,
) {
  let observedStarts = 0;
  let possibleStarts = 0;
  let additionalAttempts = 0;
  let known = emptyScreeningCharge;
  let conservative = emptyScreeningCharge;
  for (const attempt of attempts) {
    if (
      !sent.has(attempt.attemptId) ||
      attempt.receipt?.delivery === 'unsent'
    ) {
      continue;
    }
    possibleStarts += 1;
    if (attempt.receipt?.observedStart) {
      observedStarts += 1;
    }
    if (attempt.ordinal > 1) {
      additionalAttempts += 1;
    }
    known = addScreeningCharge(
      known,
      completeScreeningCharge(
        attempt.receipt?.metering.exact ?? null,
        emptyScreeningCharge,
      ),
    );
    conservative = addScreeningCharge(
      conservative,
      completeScreeningCharge(
        attempt.metering?.effectiveDebit ?? null,
        attempt.charge,
      ),
    );
  }
  return {
    observedStarts,
    possibleStarts,
    additionalAttempts,
    accepted,
    incomplete: caseCount - accepted,
    known,
    conservative,
  };
}

export function statusOf(attempt: TraceAttempt | undefined): UnrankedReason {
  if (!attempt?.receipt) {
    return 'pending';
  }
  if (attempt.receipt.status === 429) {
    return 'deferred';
  }
  if (attempt.receipt.disposition === 'refused') {
    return 'refused';
  }
  if (attempt.receipt.disposition === 'timeout') {
    return 'timeout';
  }
  if (
    attempt.observation?.disposition === 'invalid_response' ||
    attempt.receipt.disposition === 'completed' ||
    attempt.receipt.disposition === 'generation_failed'
  ) {
    return 'invalid_response';
  }
  return 'unavailable_ai';
}
