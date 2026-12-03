import {
  fitsScreeningCharge,
  hashIngestionJson,
  screeningMeterUnits,
  type ScreeningCharge,
  type ScreeningMeterWindow,
} from '@job-scout/core';
import type { Quota } from './documents.ts';
import { refuse } from './transactions.ts';

export function meterFingerprint(quota: Quota): string {
  const { scopeId, generation, meters } = quota.allowance;
  return hashIngestionJson([
    scopeId,
    generation,
    meters.map(({ id, unit, startsAtMs, endsAtMs }) => [
      id,
      unit,
      startsAtMs,
      endsAtMs,
    ]),
  ]);
}

export function windowCutoff(quota: Quota, utc: number): number {
  if (quota.closed || utc < quota.lastUtc) {
    refuse('quota_unavailable');
  }
  const { meters } = quota.allowance;
  if (meters.some((meter) => utc < meter.startsAtMs || utc >= meter.endsAtMs)) {
    refuse('quota_window');
  }
  return Math.min(...meters.map(({ endsAtMs }) => endsAtMs));
}

export function reserveQuota(
  quota: Quota,
  charge: ScreeningCharge,
  utc: number,
  policy?: readonly (Omit<ScreeningMeterWindow, 'remaining'> & {
    safetyMargin: number;
  })[],
): Quota | null {
  if (
    quota.closed ||
    quota.allowance.meters.some(
      ({ startsAtMs, endsAtMs }) => utc < startsAtMs || utc >= endsAtMs,
    )
  ) {
    return null;
  }
  windowCutoff(quota, utc);
  if (utc < quota.allowance.nextEligibleAtMs) {
    refuse(
      utc + 1_000 < quota.allowance.nextEligibleAtMs ? 'cooldown' : 'pacing',
    );
  }
  if (policy && policy.length !== quota.allowance.meters.length) {
    refuse('quota_unavailable');
  }
  for (const meter of quota.allowance.meters) {
    const required = policy?.find(({ id }) => id === meter.id);
    if (
      policy &&
      (required?.unit !== meter.unit ||
        required.startsAtMs !== meter.startsAtMs ||
        required.endsAtMs !== meter.endsAtMs ||
        !Number.isSafeInteger(required.safetyMargin) ||
        required.safetyMargin < 0)
    ) {
      refuse('quota_unavailable');
    }
    if (charge[meter.unit] > meter.remaining - (required?.safetyMargin ?? 0)) {
      return null;
    }
  }
  return {
    ...quota,
    lastUtc: utc,
    allowance: {
      ...quota.allowance,
      meters: quota.allowance.meters.map((meter) => ({
        ...meter,
        remaining: meter.remaining - charge[meter.unit],
      })),
    },
  };
}

export function reconcileQuota(
  quota: Quota,
  reserved: ScreeningCharge,
  actual: ScreeningCharge,
  eligibleToCredit: boolean,
  utc: number,
  cooldown: number | undefined,
): Quota {
  const overBound = !fitsScreeningCharge(actual, reserved);
  const meters = quota.allowance.meters.map((meter) => {
    const difference = reserved[meter.unit] - actual[meter.unit];
    const delta = eligibleToCredit ? difference : Math.min(0, difference);
    // A negative balance retains the larger debit while preventing future admission.
    return { ...meter, remaining: Math.max(0, meter.remaining + delta) };
  });
  return {
    ...quota,
    lastUtc: Math.max(quota.lastUtc, utc),
    closed: quota.closed || overBound,
    allowance: {
      ...quota.allowance,
      meters,
      nextEligibleAtMs: Math.max(
        quota.allowance.nextEligibleAtMs,
        cooldown ?? 0,
      ),
    },
  };
}

export function trustworthyCredit(
  quota: Quota,
  fingerprint: string,
  utc: number,
): boolean {
  return (
    utc >= quota.lastUtc &&
    meterFingerprint(quota) === fingerprint &&
    quota.allowance.meters.every(
      ({ startsAtMs, endsAtMs }) => startsAtMs <= utc && utc < endsAtMs,
    )
  );
}

export function commandChargeAfter(
  debit: ScreeningCharge,
  reserved: ScreeningCharge,
  actual: ScreeningCharge,
  eligibleToCredit: boolean,
): ScreeningCharge {
  const next = { ...debit };
  for (const unit of screeningMeterUnits) {
    const difference = actual[unit] - reserved[unit];
    next[unit] += eligibleToCredit ? difference : Math.max(0, difference);
  }
  return next;
}
