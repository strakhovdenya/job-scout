import { z } from 'zod';
import type { AttemptFailure, AttemptOutcome, SourceKey } from './attempt.ts';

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

export const attemptReceiptSchema = z.custom<AttemptReceipt>(() => {
  throw new Error('attemptReceiptSchema is a test-session scaffold');
});

export const statusBatchIdSchema = z.custom<StatusBatchId>(() => {
  throw new Error('statusBatchIdSchema is a test-session scaffold');
});

export const statusApplicationSchema = z.custom<StatusApplication>(() => {
  throw new Error('statusApplicationSchema is a test-session scaffold');
});
