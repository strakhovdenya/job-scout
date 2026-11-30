import { z } from 'zod';
import {
  attemptFailureSchema,
  attemptIdSchema,
  attemptOutcomeSchema,
  type AttemptFailure,
  type AttemptOutcome,
  type SourceKey,
} from './attempt.ts';
import { instantSchema } from './values.ts';

export interface AttemptReceipt {
  outcome: AttemptOutcome;
  failure: AttemptFailure | null;
  status: number | null;
  bytesRead: number;
  retryNotBefore: string | null;
}

export interface StatusBatchId {
  runId: string;
  source: SourceKey;
  requestOrdinal: number;
}

export interface StatusApplication {
  batch: {
    id: StatusBatchId;
    memberCount: number;
    appliedCount: number;
  } | null;
  recoveryRequired: boolean;
}

export const attemptReceiptSchema = z
  .strictObject({
    outcome: attemptOutcomeSchema,
    failure: attemptFailureSchema.nullable(),
    status: z.int().min(100).max(599).nullable(),
    bytesRead: z.int().nonnegative(),
    retryNotBefore: instantSchema.nullable(),
  })
  .refine(({ outcome, failure, status, bytesRead, retryNotBefore }) => {
    if (outcome === 'not_dispatched') {
      return (
        failure !== null &&
        status === null &&
        bytesRead === 0 &&
        retryNotBefore === null
      );
    }
    if (status === 429 && retryNotBefore === null) {
      return false;
    }
    if (retryNotBefore !== null && status !== 429 && status !== 503) {
      return false;
    }
    if (outcome === 'failed') {
      return failure !== null;
    }
    if (failure !== null || status === null) {
      return false;
    }
    const success = status >= 200 && status < 300;
    return outcome === 'json_body' ? success : !success;
  }, 'Inconsistent attempt receipt');

export const statusBatchIdSchema = attemptIdSchema.pick({
  runId: true,
  source: true,
  requestOrdinal: true,
});

export const statusApplicationSchema = z.strictObject({
  batch: z
    .strictObject({
      id: statusBatchIdSchema,
      memberCount: z.int().min(1).max(100),
      appliedCount: z.int().nonnegative(),
    })
    .refine(({ appliedCount, memberCount }) => appliedCount <= memberCount)
    .nullable(),
  recoveryRequired: z.boolean(),
});
