import {
  completeScreeningCharge,
  emptyScreeningCharge,
  retainedScreeningCharge,
  type screeningSettlementSchema,
} from '@job-scout/core';
import { reconcileQuota, trustworthyCredit } from './allowance.ts';
import type { Quota, StoredAttempt, Work } from './documents.ts';

export function reconcileScreeningSettlement(
  row: Work,
  attempt: StoredAttempt,
  receipt: ReturnType<typeof screeningSettlementSchema.parse>,
  balance: Quota,
  utc: number,
  mayPublish: boolean,
) {
  const known = receipt.usage ?? receipt.partialUsage;
  const actualCharge =
    receipt.delivery === 'unsent'
      ? emptyScreeningCharge
      : completeScreeningCharge(known, attempt.charge);
  const mayCredit = trustworthyCredit(balance, attempt.meterFingerprint, utc);
  let cooldown: number | undefined;
  if (receipt.kind === 'rate_limited' && receipt.retryAfterMs !== undefined) {
    cooldown = utc + receipt.retryAfterMs;
  }
  const quota = reconcileQuota(
    balance,
    attempt.charge,
    actualCharge,
    mayCredit,
    utc,
    cooldown,
  );
  if (receipt.kind === 'rate_limited' && cooldown === undefined) {
    quota.closed = true;
  }
  const { decision, ...evidence } =
    receipt.kind === 'accepted' ? receipt : { ...receipt, decision: null };
  const publish = mayPublish && mayCredit && !balance.closed;
  let kind = evidence.kind;
  if (kind === 'accepted' && !publish) {
    kind = 'cancelled';
  }
  const conservativeCharge = retainedScreeningCharge(
    mayCredit
      ? actualCharge
      : {
          requests: Math.max(actualCharge.requests, attempt.charge.requests),
          inputTokens: Math.max(
            actualCharge.inputTokens,
            attempt.charge.inputTokens,
          ),
          completionTokens: Math.max(
            actualCharge.completionTokens,
            attempt.charge.completionTokens,
          ),
          combinedTokens: Math.max(
            actualCharge.combinedTokens,
            attempt.charge.combinedTokens,
          ),
        },
    completeScreeningCharge(known, emptyScreeningCharge),
  );
  const completed: StoredAttempt = {
    ...attempt,
    state: 'settled',
    updatedAt: utc,
    settlement: { ...evidence, kind, conservativeCharge },
  };
  const retryable =
    kind === 'retryable' || (kind === 'rate_limited' && cooldown !== undefined);
  const updated: Work = {
    ...row,
    attempts: [...row.attempts.slice(0, -1), completed],
    accepted: publish ? decision : null,
    nextEligibleAtMs:
      retryable && row.attempts.length < 4
        ? Math.max(utc + 1_000, cooldown ?? 0)
        : null,
  };
  return { updated, completed, quota, actualCharge, mayCredit };
}
