import { expect, it } from 'vitest';
import { deriveVisibility, type AvailabilityEvidence } from './availability.ts';

const providerTime = '2026-11-30T10:00:00.000Z';
const receiptTime = '2026-11-30T10:01:00.000Z';
const policy = {
  display: 'allowed',
  validUntil: '2026-12-07T10:00:00.000Z',
} as const;
const open = {
  state: 'open',
  reason: 'jobicy_active',
  checkedAt: receiptTime,
  providerCheckedAt: providerTime,
} satisfies AvailabilityEvidence;
const clear = { batch: null, recoveryRequired: false };

it('suppresses current open visibility while a known confirmation remains historical during recovery', () => {
  const record = {
    availability: open,
    expiresAt: null,
    statusPendingReason: null,
  };
  expect(deriveVisibility(record, receiptTime, policy, clear)).toMatchObject({
    visibility: 'active',
  });
  expect(
    deriveVisibility(record, receiptTime, policy, {
      ...clear,
      recoveryRequired: true,
    }),
  ).toMatchObject({ visibility: 'unconfirmed' });
  expect(record.availability).toEqual(open);
});

it.each([
  {
    name: 'confirmed closed',
    state: 'closed',
    reason: 'jobicy_closed',
    visibility: 'unavailable',
  },
  {
    name: 'provider unknown',
    state: 'unknown',
    reason: 'jobicy_unknown',
    visibility: 'unconfirmed',
  },
] as const)('derives visibility for $name', ({ state, reason, visibility }) => {
  const record = {
    availability: { ...open, state, reason },
    expiresAt: null,
    statusPendingReason: null,
  };
  expect(deriveVisibility(record, receiptTime, policy, clear)).toMatchObject({
    visibility,
  });
});
