import type { z } from 'zod';
import type { RecordId } from './observation.ts';
import type { Instant } from './run-contracts.ts';
import type { StatusApplication } from './run-evidence.ts';
import type { SourcePolicy } from './source-settings.ts';

export interface AvailabilityEvidence {
  state: 'open' | 'closed' | 'unknown';
  reason:
    | 'unchecked'
    | 'jobicy_active'
    | 'jobicy_closed'
    | 'jobicy_unknown'
    | 'himalayas_200'
    | 'himalayas_410'
    | 'himalayas_404'
    | 'expiry';
  checkedAt: Instant | null;
  providerCheckedAt: Instant | null;
}

export type StatusPendingReason = string;

export type StatusMemberCheck =
  | { recordId: RecordId; kind: 'evidence'; evidence: AvailabilityEvidence }
  | { recordId: RecordId; kind: 'pending'; reason: StatusPendingReason };

export type Visibility = 'active' | 'unconfirmed' | 'unavailable' | 'blocked';
export type Freshness = 'fresh' | 'stale' | 'unchecked';

export declare const availabilityEvidenceSchema: z.ZodType<AvailabilityEvidence>;
export declare const statusMemberCheckSchema: z.ZodType<StatusMemberCheck>;

export function deriveVisibility(
  _record: {
    availability: AvailabilityEvidence;
    statusPendingReason: StatusPendingReason | null;
    expiresAt: Instant | null;
  },
  _now: Instant,
  _policy: Pick<SourcePolicy, 'display' | 'validUntil'>,
  _statusApplication: StatusApplication,
): { visibility: Visibility; freshness: Freshness } {
  throw new Error('Issue #10: deriveVisibility is not implemented');
}
