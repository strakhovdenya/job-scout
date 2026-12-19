import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema } from '../screening.ts';
import { screeningDecisionV2Schema } from './decision-v2.ts';
import { screeningBasisIdentitySchema } from './input.ts';

const quantity = z.int().nonnegative();

export const screeningChargeSchema = z.strictObject({
  requests: quantity,
  inputTokens: quantity,
  completionTokens: quantity,
  combinedTokens: quantity,
});
export const screeningBoundSchema = screeningChargeSchema.refine(
  (value) => value.combinedTokens >= value.inputTokens + value.completionTokens,
);

export const screeningMeterUnits = [
  'requests',
  'inputTokens',
  'completionTokens',
  'combinedTokens',
] as const;
export const screeningMeterUnitSchema = z.enum(screeningMeterUnits);
export const screeningMeterEvidenceSchema = z
  .strictObject({
    kind: z.enum(['reliable', 'partial', 'contradictory', 'absent']),
    exact: screeningChargeSchema.partial(),
    lowerBound: screeningChargeSchema.partial(),
    unrepresentable: screeningMeterUnitSchema.array().max(4),
  })
  .refine(({ kind, exact, lowerBound, unrepresentable }) => {
    if (
      new Set(unrepresentable).size !== unrepresentable.length ||
      unrepresentable.some(
        (unit) => exact[unit] !== undefined || lowerBound[unit] !== undefined,
      ) ||
      screeningMeterUnits.some((unit) => {
        const observed = exact[unit];
        return observed !== undefined && (lowerBound[unit] ?? 0) > observed;
      })
    ) {
      return false;
    }
    if (kind === 'absent') {
      return (
        Object.keys(exact).length === 0 &&
        Object.keys(lowerBound).length === 0 &&
        unrepresentable.length === 0
      );
    }
    if (kind === 'reliable') {
      return (
        exact.requests === 1 &&
        exact.inputTokens !== undefined &&
        exact.completionTokens !== undefined &&
        exact.inputTokens + exact.completionTokens === exact.combinedTokens &&
        unrepresentable.length === 0
      );
    }
    return true;
  });
export const screeningMeterSettlementSchema = screeningMeterEvidenceSchema
  .safeExtend({
    reservation: screeningBoundSchema,
    effectiveDebit: screeningChargeSchema.partial(),
    uncertainLiability: screeningChargeSchema.partial(),
  })
  .refine(
    (settlement) =>
      matchesMeterAmounts(settlement, 'responded') ||
      (settlement.kind === 'absent' &&
        matchesMeterAmounts(settlement, 'unsent')),
  );
export const screeningQuotaIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const screeningQuotaTimeSchema = quantity.max(8_640_000_000_000_000);
export const screeningRequestDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const screeningWorkIdentitySchema = z.strictObject({
  campaignId: screeningQuotaIdSchema,
  caseId: screeningQuotaIdSchema,
  campaignDigest: screeningRequestDigestSchema,
  caseDigest: screeningRequestDigestSchema,
  basis: screeningBasisIdentitySchema,
  requestDigest: screeningRequestDigestSchema,
});
const settlementEvidence = z.strictObject({
  delivery: z.enum(['unsent', 'possible', 'responded']),
  usage: screeningChargeSchema.nullable(),
  partialUsage: screeningChargeSchema.partial().optional(),
  metering: screeningMeterEvidenceSchema.optional(),
  validatedResponse: z.boolean().optional(),
  rawOutcome: screeningOutcomeSchema.nullable(),
  retryAfterMs: screeningQuotaTimeSchema.optional(),
  observedStart: z.boolean().optional(),
  receiptDigest: screeningRequestDigestSchema.optional(),
  conservativeCharge: screeningChargeSchema.optional(),
});
const disposition = z.enum([
  'refused',
  'retryable',
  'permanent',
  'rate_limited',
  'cancelled',
]);
export const screeningSettlementSchema = z.discriminatedUnion('kind', [
  settlementEvidence.extend({
    kind: z.literal('accepted'),
    decision: screeningDecisionV2Schema,
  }),
  settlementEvidence.extend({ kind: disposition }),
]);
export const screeningAttemptReceiptSchema = settlementEvidence.extend({
  kind: disposition.or(z.literal('accepted')),
});
export const screeningAttemptSchema = z.strictObject({
  id: screeningRequestDigestSchema,
  charge: screeningBoundSchema,
  ordinal: quantity.min(1).max(4),
  state: z.enum(['reserved', 'authorized', 'settled']),
  logicalCommandId: screeningQuotaIdSchema,
  settlement: screeningSettlementSchema.optional(),
  authorizationUntilMs: z.number().optional(),
});
export const screeningLocalAuthorizationFields = {
  localAuthorizationId: screeningQuotaIdSchema,
  localAuthorizationCeiling: quantity.positive(),
};

const providerMeterSchema = z
  .strictObject({
    id: screeningQuotaIdSchema,
    unit: z.enum(screeningMeterUnits),
    startsAtMs: screeningQuotaTimeSchema,
    endsAtMs: screeningQuotaTimeSchema,
    remaining: quantity,
  })
  .refine(({ startsAtMs, endsAtMs }) => startsAtMs < endsAtMs);
const localMeterSchema = providerMeterSchema
  .safeExtend(screeningLocalAuthorizationFields)
  .refine(
    ({ remaining, localAuthorizationCeiling }) =>
      remaining <= localAuthorizationCeiling,
  );
const meterSchema: z.ZodType<ScreeningMeterWindow> = z.union([
  providerMeterSchema,
  localMeterSchema,
]);

export function hasConsistentScreeningLocalAuthorization(
  meters: readonly Pick<ScreeningMeterWindow, 'id' | 'localAuthorizationId'>[],
): boolean {
  const ids = new Set(
    meters.map(({ localAuthorizationId }) => localAuthorizationId),
  );
  ids.delete(undefined);
  return ids.size <= 1;
}

export function sameScreeningMeterIdentity(
  left: Omit<ScreeningMeterWindow, 'remaining'>,
  right: Omit<ScreeningMeterWindow, 'remaining'>,
): boolean {
  return (
    left.id === right.id &&
    left.unit === right.unit &&
    left.startsAtMs === right.startsAtMs &&
    left.endsAtMs === right.endsAtMs &&
    left.localAuthorizationId === right.localAuthorizationId &&
    left.localAuthorizationCeiling === right.localAuthorizationCeiling
  );
}

export function hasScreeningMeterCoverage(
  meters: readonly Pick<ScreeningMeterWindow, 'id' | 'unit'>[],
): boolean {
  const units = new Set(meters.map(({ unit }) => unit));
  return (
    new Set(meters.map(({ id }) => id)).size === meters.length &&
    units.has('requests') &&
    (units.has('combinedTokens') ||
      (units.has('inputTokens') && units.has('completionTokens')))
  );
}

export const screeningAllowanceSchema = z
  .strictObject({
    scopeId: screeningQuotaIdSchema,
    generation: screeningQuotaIdSchema,
    nextEligibleAtMs: screeningQuotaTimeSchema,
    meters: z.array(meterSchema).min(1).max(32),
  })
  .refine(
    ({ meters }) =>
      hasScreeningMeterCoverage(meters) &&
      hasConsistentScreeningLocalAuthorization(meters),
  );

export const rankingDecisionsAllowanceSchema = z
  .strictObject(screeningAllowanceSchema.shape)
  .refine(
    ({ meters }) =>
      new Set(meters.map(({ id }) => id)).size === meters.length &&
      meters.some(({ unit }) => unit === 'requests') &&
      meters.some(
        ({ unit }) => unit === 'inputTokens' || unit === 'combinedTokens',
      ) &&
      hasConsistentScreeningLocalAuthorization(meters),
  );

export const emptyScreeningCharge: ScreeningCharge = Object.freeze({
  requests: 0,
  inputTokens: 0,
  completionTokens: 0,
  combinedTokens: 0,
});

export function settleScreeningMeter(
  reservation: ScreeningCharge,
  evidence: ScreeningMeterEvidenceV3,
  delivery: ScreeningMeterDelivery,
  trustedWindow: boolean,
): ScreeningMeterSettlementV3 {
  const effectiveDebit: Partial<Record<ScreeningMeterUnit, number>> = {};
  const uncertainLiability: Partial<Record<ScreeningMeterUnit, number>> = {};
  const mayRelease = trustedWindow && evidence.kind !== 'contradictory';
  for (const unit of screeningMeterUnits) {
    if (evidence.unrepresentable.includes(unit)) {
      continue;
    }
    const exact = evidence.exact[unit];
    const floor = Math.max(exact ?? 0, evidence.lowerBound[unit] ?? 0);
    let debit = Math.max(reservation[unit], floor);
    if (mayRelease && delivery === 'unsent') {
      debit = 0;
    } else if (mayRelease && exact !== undefined) {
      debit = Math.max(exact, floor);
    }
    effectiveDebit[unit] = debit;
    uncertainLiability[unit] = Math.max(0, debit - floor);
  }
  return { ...evidence, reservation, effectiveDebit, uncertainLiability };
}

type ScreeningMeterDelivery = 'unsent' | 'possible' | 'responded';

function matchesMeterAmounts(
  settlement: ScreeningMeterSettlementV3,
  delivery: ScreeningMeterDelivery,
) {
  const { reservation, effectiveDebit, uncertainLiability, ...evidence } =
    settlement;
  return [false, true].some((trusted) => {
    const expected = settleScreeningMeter(
      reservation,
      evidence,
      delivery,
      trusted,
    );
    return screeningMeterUnits.every(
      (unit) =>
        effectiveDebit[unit] === expected.effectiveDebit[unit] &&
        uncertainLiability[unit] === expected.uncertainLiability[unit],
    );
  });
}

export function screeningMeterSettlementMatchesReceipt({
  charge,
  receipt,
  metering,
}: {
  charge: ScreeningCharge;
  receipt: {
    delivery: ScreeningMeterDelivery;
    metering: ScreeningMeterEvidenceV3;
  };
  metering: ScreeningMeterSettlementV3;
}) {
  const {
    reservation,
    effectiveDebit: _debit,
    uncertainLiability: _liability,
    ...evidence
  } = metering;
  return (
    canonicalIngestionJson(charge) === canonicalIngestionJson(reservation) &&
    canonicalIngestionJson(receipt.metering) ===
      canonicalIngestionJson(evidence) &&
    (receipt.delivery === 'responded' || metering.kind === 'absent') &&
    (metering.kind !== 'absent' ||
      matchesMeterAmounts(metering, receipt.delivery))
  );
}

export function completeScreeningCharge(
  known:
    | Readonly<Partial<Record<ScreeningMeterUnit, number | undefined>>>
    | null
    | undefined,
  fallback: ScreeningCharge,
): ScreeningCharge {
  return {
    requests: known?.requests ?? fallback.requests,
    inputTokens: known?.inputTokens ?? fallback.inputTokens,
    completionTokens: known?.completionTokens ?? fallback.completionTokens,
    combinedTokens: known?.combinedTokens ?? fallback.combinedTokens,
  };
}

export function addScreeningCharge(
  a: ScreeningCharge,
  b: ScreeningCharge,
): ScreeningCharge {
  return {
    requests: a.requests + b.requests,
    inputTokens: a.inputTokens + b.inputTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    combinedTokens: a.combinedTokens + b.combinedTokens,
  };
}

export function retainedScreeningCharge(
  reservation: ScreeningCharge,
  usage: ScreeningCharge,
): ScreeningCharge {
  return {
    requests: Math.max(0, reservation.requests - usage.requests),
    inputTokens: Math.max(0, reservation.inputTokens - usage.inputTokens),
    completionTokens: Math.max(
      0,
      reservation.completionTokens - usage.completionTokens,
    ),
    combinedTokens: Math.max(
      0,
      reservation.combinedTokens - usage.combinedTokens,
    ),
  };
}

export function fitsScreeningCharge(
  charge: ScreeningCharge,
  limit: ScreeningCharge,
): boolean {
  return screeningMeterUnits.every((unit) => charge[unit] <= limit[unit]);
}

export interface ScreeningCharge {
  readonly requests: number;
  readonly inputTokens: number;
  readonly completionTokens: number;
  readonly combinedTokens: number;
}

export type ScreeningMeterUnit = keyof ScreeningCharge;

export interface ScreeningMeterEvidenceV3 {
  readonly kind: 'reliable' | 'partial' | 'contradictory' | 'absent';
  readonly exact: Readonly<
    Partial<Record<ScreeningMeterUnit, number | undefined>>
  >;
  readonly lowerBound: Readonly<
    Partial<Record<ScreeningMeterUnit, number | undefined>>
  >;
  readonly unrepresentable: readonly ScreeningMeterUnit[];
}

export interface ScreeningMeterSettlementV3 extends ScreeningMeterEvidenceV3 {
  readonly reservation: ScreeningCharge;
  readonly effectiveDebit: Readonly<
    Partial<Record<ScreeningMeterUnit, number | undefined>>
  >;
  readonly uncertainLiability: Readonly<
    Partial<Record<ScreeningMeterUnit, number | undefined>>
  >;
}

export interface ScreeningMeterWindow {
  readonly id: string;
  readonly unit: ScreeningMeterUnit;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly remaining: number;
  readonly localAuthorizationId?: string;
  readonly localAuthorizationCeiling?: number;
}

export interface ScreeningAllowance {
  readonly scopeId: string;
  readonly generation: string;
  readonly meters: readonly ScreeningMeterWindow[];
  readonly nextEligibleAtMs: number;
}
