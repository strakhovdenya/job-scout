import {
  screeningQuotaTimeSchema,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type { StoredAttemptV3, StoredWorkV3 } from './documents-v3.ts';
import type { Command } from './documents.ts';
import type { ScreeningRecords } from './repository-records.ts';

export const nextCommandMs = 60_000;

export function groupRetryScope(receipt: ScreeningPhysicalReceiptV3) {
  if (receipt.status === 429) {
    return 'later';
  }
  if (
    receipt.disposition === 'cleanup_failed' ||
    (receipt.disposition === 'timeout' && receipt.completion === 'evidenced')
  ) {
    return 'later';
  }
  if (
    receipt.completion !== 'evidenced' &&
    (receipt.disposition === 'timeout' ||
      receipt.disposition === 'transport_failure' ||
      [500, 502, 503, 504].includes(receipt.status ?? 0))
  ) {
    return 'command';
  }
  return null;
}

export async function groupEligibility(
  row: StoredWorkV3,
  current: string,
  matchesParticipation: ScreeningRecords['matchesParticipation'],
  priorCommand: (id: string) => Promise<Command | null>,
  priorAttempt: (id: string) => Promise<StoredAttemptV3 | null>,
) {
  if (
    row.accepted ||
    row.participations.length >= 4 ||
    row.participations.filter(
      ({ logicalCommandId }) => logicalCommandId === current,
    ).length >= 2
  ) {
    return null;
  }
  const last = row.participations.at(-1);
  if (!last) {
    return 0;
  }
  if (!last.disposition || row.nextEligibleAtMs === null) {
    return null;
  }
  const attempt = await priorAttempt(last.attemptId);
  if (!attempt?.receipt || !matchesParticipation(attempt, row, last.ordinal)) {
    return null;
  }
  const retry = groupRetryScope(attempt.receipt);
  if (
    retry === null ||
    (attempt.receipt.status === 429 &&
      attempt.receipt.retryAfterMs === undefined)
  ) {
    return null;
  }
  if (last.logicalCommandId === current) {
    return retry === 'command' ? row.nextEligibleAtMs : null;
  }
  const previous = await priorCommand(last.logicalCommandId);
  if (!previous) {
    return null;
  }
  return (
    screeningQuotaTimeSchema.safeParse(
      Math.max(
        row.nextEligibleAtMs,
        (previous.lastClosedAt ?? previous.deadline) + nextCommandMs,
      ),
    ).data ?? null
  );
}
