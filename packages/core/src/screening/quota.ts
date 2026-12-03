import { z } from 'zod';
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
const meterSchema = z
  .strictObject({
    id: screeningQuotaIdSchema,
    unit: z.enum(screeningMeterUnits),
    startsAtMs: screeningQuotaTimeSchema,
    endsAtMs: screeningQuotaTimeSchema,
    remaining: quantity,
  })
  .refine(({ startsAtMs, endsAtMs }) => startsAtMs < endsAtMs);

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
  .refine(({ meters }) => hasScreeningMeterCoverage(meters));

export const emptyScreeningCharge: ScreeningCharge = Object.freeze({
  requests: 0,
  inputTokens: 0,
  completionTokens: 0,
  combinedTokens: 0,
});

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

export interface ScreeningMeterWindow {
  readonly id: string;
  readonly unit: ScreeningMeterUnit;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly remaining: number;
}

export interface ScreeningAllowance {
  readonly scopeId: string;
  readonly generation: string;
  readonly meters: readonly ScreeningMeterWindow[];
  readonly nextEligibleAtMs: number;
}
