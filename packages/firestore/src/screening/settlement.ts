import {
  completeScreeningCharge,
  emptyScreeningCharge,
  retainedScreeningCharge,
  screeningQuotaTimeSchema,
  settleScreeningMeter,
  type ScreeningCharge,
  type ScreeningMeterEvidenceV3,
  type screeningSettlementSchema,
} from '@job-scout/core';
import {
  commandChargeAfter,
  meterFingerprint,
  reconcileQuota,
  trustworthyCredit,
} from './allowance.ts';
import type { Command, Quota, StoredAttempt, Work } from './documents.ts';

export function reconcileScreeningMeter(
  command: Command,
  quota: Quota,
  fingerprint: string,
  reservation: ScreeningCharge,
  evidence: ScreeningMeterEvidenceV3,
  delivery: 'unsent' | 'possible' | 'responded',
  utc: number,
  cooldown: number | undefined,
  unavailableCooldown: boolean,
) {
  const trusted = trustworthyCredit(quota, fingerprint, utc);
  const settlement = settleScreeningMeter(
    reservation,
    evidence,
    delivery,
    trusted,
  );
  const effective = completeScreeningCharge(
    settlement.effectiveDebit,
    reservation,
  );
  const updatedCommand = commandChargeAfter(
    command,
    reservation,
    effective,
    trusted,
    settlement.unrepresentable,
  );
  const adjustedQuota =
    meterFingerprint(quota) === fingerprint
      ? reconcileQuota(
          quota,
          reservation,
          effective,
          trusted,
          utc,
          cooldown,
          updatedCommand.unrepresentableDebit,
          (evidence.kind === 'contradictory' &&
            quota.meterBinding === undefined) ||
            unavailableCooldown,
        )
      : quota;
  return {
    settlement,
    effective,
    command: updatedCommand,
    quota: adjustedQuota,
    trusted,
  };
}

export function reconcileScreeningSettlement(
  row: Work,
  attempt: StoredAttempt,
  receipt: ReturnType<typeof screeningSettlementSchema.parse>,
  balance: Quota,
  command: Command,
  utc: number,
  mayPublish: boolean,
) {
  const known = receipt.usage ?? receipt.partialUsage;
  const evidence =
    receipt.metering ??
    ({
      kind: known ? 'partial' : 'absent',
      exact: known ?? {},
      lowerBound: {},
      unrepresentable: [],
    } satisfies ScreeningMeterEvidenceV3);
  let cooldown: number | undefined;
  if (receipt.kind === 'rate_limited' && receipt.retryAfterMs !== undefined) {
    const checked = screeningQuotaTimeSchema.safeParse(
      utc + receipt.retryAfterMs,
    );
    if (checked.success) {
      cooldown = checked.data;
    }
  }
  const metered = reconcileScreeningMeter(
    command,
    balance,
    attempt.meterFingerprint,
    attempt.charge,
    evidence,
    receipt.delivery,
    utc,
    cooldown,
    receipt.kind === 'rate_limited' && cooldown === undefined,
  );
  const { decision, ...receiptEvidence } =
    receipt.kind === 'accepted' ? receipt : { ...receipt, decision: null };
  const publish = mayPublish && metered.trusted && !balance.closed;
  let kind = receiptEvidence.kind;
  if (kind === 'accepted' && !publish) {
    kind = 'cancelled';
  }
  const conservativeCharge = retainedScreeningCharge(
    metered.effective,
    completeScreeningCharge(known, emptyScreeningCharge),
  );
  const completed: StoredAttempt = {
    ...attempt,
    state: 'settled',
    updatedAt: utc,
    settlement: { ...receiptEvidence, kind, conservativeCharge },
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
  return { updated, completed, quota: metered.quota, command: metered.command };
}
