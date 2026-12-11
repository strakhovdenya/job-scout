import {
  fitsScreeningCharge,
  hashIngestionJson,
  screeningMeterUnits,
  type ScreeningCharge,
  type ScreeningMeterUnit,
  type ScreeningMeterWindow,
} from '@job-scout/core';
import type { Command, Quota } from './documents.ts';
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
  unrepresentable: readonly ScreeningMeterUnit[] = [],
  close = false,
): Quota {
  const overBound = !fitsScreeningCharge(actual, reserved);
  let overflow = false;
  const meters = quota.allowance.meters.map((meter) => {
    if (unrepresentable.includes(meter.unit)) {
      return { ...meter, remaining: 0 };
    }
    const difference = reserved[meter.unit] - actual[meter.unit];
    const delta = eligibleToCredit ? difference : Math.min(0, difference);
    const remaining = meter.remaining + delta;
    if (!Number.isSafeInteger(remaining)) {
      overflow = true;
      return { ...meter, remaining: 0 };
    }
    return { ...meter, remaining: Math.max(0, remaining) };
  });
  return {
    ...quota,
    lastUtc: Math.max(quota.lastUtc, utc),
    closed:
      quota.closed ||
      overBound ||
      close ||
      overflow ||
      unrepresentable.length > 0,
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
  command: Command,
  reserved: ScreeningCharge,
  actual: ScreeningCharge,
  eligibleToCredit: boolean,
  unknownUnits: readonly ScreeningMeterUnit[] = [],
) {
  const debit = { ...command.debit };
  const unrepresentable = new Set(command.unrepresentableDebit);
  for (const unit of screeningMeterUnits) {
    if (unknownUnits.includes(unit) || unrepresentable.has(unit)) {
      unrepresentable.add(unit);
      continue;
    }
    const difference = actual[unit] - reserved[unit];
    const next =
      debit[unit] + (eligibleToCredit ? difference : Math.max(0, difference));
    if (!Number.isSafeInteger(next) || next < 0) {
      unrepresentable.add(unit);
      continue;
    }
    debit[unit] = next;
  }
  return {
    ...command,
    debit,
    ...(unrepresentable.size > 0
      ? { unrepresentableDebit: [...unrepresentable] }
      : {}),
  };
}
