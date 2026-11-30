import { expect, it } from 'vitest';
import {
  attemptReceiptSchema,
  statusApplicationSchema,
  statusBatchIdSchema,
  type AttemptReceipt,
  type StatusApplication,
  type StatusBatchId,
} from '../index.ts';

const batchId: StatusBatchId = {
  runId: '68c4036e-0db4-4c8d-8fba-cd93a30ec447',
  source: 'jobicy',
  requestOrdinal: 0,
};

it('accepts a logical status batch identifier independent of attempt number', () => {
  expect(statusBatchIdSchema.parse(batchId)).toEqual(batchId);
  expect(
    statusBatchIdSchema.safeParse({ ...batchId, attemptNumber: 2 }).success,
  ).toBe(false);
  expect(
    statusBatchIdSchema.safeParse({ ...batchId, requestOrdinal: -1 }).success,
  ).toBe(false);
});

it('allows only bounded status application counts and no member IDs or payload', () => {
  const application: StatusApplication = {
    batch: { id: batchId, memberCount: 100, appliedCount: 25 },
    recoveryRequired: false,
  };
  const batch = application.batch;

  expect(statusApplicationSchema.parse(application)).toEqual(application);
  for (const change of [
    { memberCount: 101 },
    { memberCount: 0 },
    { appliedCount: 101 },
    { requestedRecordIds: ['a'.repeat(64)] },
    { payload: 'synthetic' },
  ]) {
    expect(
      statusApplicationSchema.safeParse({
        ...application,
        batch: { ...batch, ...change },
      }).success,
    ).toBe(false);
  }
});

it('accepts the partial 503 receipt with only stable response evidence', () => {
  const receipt: AttemptReceipt = {
    outcome: 'failed',
    failure: 'transport',
    status: 503,
    bytesRead: 17,
    retryNotBefore: '2026-11-30T10:00:06.000Z',
  };

  expect(attemptReceiptSchema.parse(receipt)).toEqual(receipt);
  for (const change of [
    { body: 'synthetic' },
    { url: 'https://jobicy.com/api/v2/remote-jobs' },
    { retryNotBefore: '2026-11-30T10:00:06Z' },
    { retryNotBefore: 6 },
    { bytesRead: -1 },
    { bytesRead: 1.5 },
  ]) {
    expect(
      attemptReceiptSchema.safeParse({ ...receipt, ...change }).success,
    ).toBe(false);
  }
});

it('requires zero bytes and no response evidence for an unsent receipt', () => {
  const receipt: AttemptReceipt = {
    outcome: 'not_dispatched',
    failure: 'admission_refused',
    status: null,
    bytesRead: 0,
    retryNotBefore: null,
  };

  expect(attemptReceiptSchema.parse(receipt)).toEqual(receipt);
  for (const change of [
    { bytesRead: 1 },
    { status: 429 },
    { retryNotBefore: '2026-11-30T10:01:00.000Z' },
  ]) {
    expect(
      attemptReceiptSchema.safeParse({ ...receipt, ...change }).success,
    ).toBe(false);
  }
});
