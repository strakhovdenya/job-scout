import {
  emptyScreeningCharge,
  fitsScreeningCharge,
  hashIngestionJson,
  screeningMeterUnits,
  type ScreeningCharge,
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
): Quota {
  windowCutoff(quota, utc);
  if (utc < quota.allowance.nextEligibleAtMs) {
    refuse(
      utc + 1_000 < quota.allowance.nextEligibleAtMs ? 'cooldown' : 'pacing',
    );
  }
  if (
    quota.allowance.meters.some(
      ({ unit, remaining }) => charge[unit] > remaining,
    )
  ) {
    refuse('quota_exhausted');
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

export function chargedUnits(
  disposition: 'unsent' | 'possible' | 'responded',
  usage: ScreeningCharge | null,
  bound: ScreeningCharge,
): ScreeningCharge {
  if (disposition === 'unsent') {
    return emptyScreeningCharge;
  }
  return usage ?? bound;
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
