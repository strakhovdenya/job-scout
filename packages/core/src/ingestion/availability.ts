import { z } from 'zod';
import type { Instant } from './run-contracts.ts';
import type { StatusApplication } from './run-evidence.ts';
import type { SourcePolicy } from './source-settings.ts';
import { instantSchema } from './values.ts';

export const availabilityEvidenceSchema = z
  .strictObject({
    state: z.enum(['open', 'closed', 'unknown']),
    reason: z.enum([
      'unchecked',
      'jobicy_active',
      'jobicy_closed',
      'jobicy_unknown',
      'himalayas_200',
      'himalayas_410',
      'himalayas_404',
      'expiry',
    ]),
    checkedAt: instantSchema.nullable(),
    providerCheckedAt: instantSchema.nullable(),
  })
  .refine(({ state, reason, checkedAt, providerCheckedAt }) => {
    switch (reason) {
      case 'unchecked':
        return (
          state === 'unknown' &&
          checkedAt === null &&
          providerCheckedAt === null
        );
      case 'himalayas_404':
        return (
          state === 'unknown' &&
          checkedAt !== null &&
          providerCheckedAt === null
        );
      case 'jobicy_active':
      case 'jobicy_closed':
      case 'jobicy_unknown': {
        const expected = {
          jobicy_active: 'open',
          jobicy_closed: 'closed',
          jobicy_unknown: 'unknown',
        } as const;
        return (
          state === expected[reason] &&
          checkedAt !== null &&
          providerCheckedAt !== null &&
          providerCheckedAt <= checkedAt
        );
      }
      default:
        return (
          checkedAt !== null &&
          providerCheckedAt === null &&
          state === (reason === 'himalayas_200' ? 'open' : 'closed')
        );
    }
  });

export const statusPendingReasonSchema = z.enum([
  'missing_member',
  'invalid_member',
  'invalid_provider_time',
  'out_of_order',
  'transport',
]);
export const statusMemberCheckSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    recordId: z.string().regex(/^[a-f0-9]{64}$/u),
    kind: z.literal('evidence'),
    evidence: availabilityEvidenceSchema,
  }),
  z.strictObject({
    recordId: z.string().regex(/^[a-f0-9]{64}$/u),
    kind: z.literal('pending'),
    reason: statusPendingReasonSchema,
  }),
]);

export type AvailabilityEvidence = z.infer<typeof availabilityEvidenceSchema>;
export type StatusPendingReason = z.infer<typeof statusPendingReasonSchema>;
export type StatusMemberCheck = z.infer<typeof statusMemberCheckSchema>;
export type Visibility = 'active' | 'unconfirmed' | 'unavailable' | 'blocked';
export type Freshness = 'fresh' | 'stale' | 'unchecked';

export function deriveVisibility(
  record: {
    availability: AvailabilityEvidence;
    statusPendingReason: StatusPendingReason | null;
    expiresAt: Instant | null;
  },
  now: Instant,
  policy: Pick<SourcePolicy, 'display' | 'validUntil'>,
  statusApplication: StatusApplication,
): { visibility: Visibility; freshness: Freshness } {
  const { availability, expiresAt, statusPendingReason } = record;
  const evidenceTime = availability.providerCheckedAt ?? availability.checkedAt;
  const ageMs =
    evidenceTime === null ? null : Date.parse(now) - Date.parse(evidenceTime);
  let freshness: Freshness = 'unchecked';
  if (ageMs !== null) {
    const interval =
      availability.providerCheckedAt === null ? 1_800_000 : 86_400_000;
    freshness = ageMs >= 0 && ageMs < interval ? 'fresh' : 'stale';
  }
  if (policy.display !== 'allowed' || now >= policy.validUntil) {
    return { visibility: 'blocked', freshness };
  }
  if (
    (expiresAt !== null && now >= expiresAt) ||
    availability.state === 'closed'
  ) {
    return { visibility: 'unavailable', freshness };
  }
  if (
    availability.state === 'open' &&
    freshness === 'fresh' &&
    statusPendingReason === null &&
    statusApplication.batch === null &&
    !statusApplication.recoveryRequired
  ) {
    return { visibility: 'active', freshness };
  }
  return { visibility: 'unconfirmed', freshness };
}
