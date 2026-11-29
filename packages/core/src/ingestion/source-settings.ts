import type { z } from 'zod';
import type { SourceKey } from './attempt.ts';

export declare const sourcePolicySchema: z.ZodType<{
  source: SourceKey;
  revision: string;
  references: string[];
  verifiedOn: string;
  validUntil: string;
  scope: 'private_local';
  collect: 'allowed' | 'blocked' | 'unresolved';
  status: 'allowed' | 'blocked' | 'unresolved';
  store: 'allowed' | 'blocked' | 'unresolved';
  display: 'allowed' | 'blocked' | 'unresolved';
  measure: 'allowed' | 'blocked' | 'unresolved';
  export: 'blocked';
  ai: 'blocked';
  attribution: { name: string; url: string };
  retention: 'jobicy_pilot' | 'himalayas_expiring';
  retainNonIdentifyingAggregates: boolean;
}>;
export type SourcePolicy = z.infer<typeof sourcePolicySchema>;

export declare const sourceSettingsSchema: z.ZodType<{
  source: 'jobicy';
  enabled: boolean;
  policy: SourcePolicy | null;
  hostname: 'jobicy.com';
  feedEndpoint: 'https://jobicy.com/api/jobs';
  statusEndpoint: 'https://jobicy.com/api/jobs/status';
  filters: {
    count: 50;
    geo: 'germany,europe,anywhere';
    industry: 'engineering';
  };
  budgets: {
    maxPages: number;
    maxRecords: number;
    maxFeedAttempts: number;
    maxStatusAttempts: number;
    maxAttempts: number;
    maxFeedBodyBytes: number;
    maxStatusBodyBytes: number;
    maxFeedBytes: number;
    maxStatusBytes: number;
    maxBytes: number;
    maxElapsedMs: number;
    feedElapsedMs: number;
    attemptTimeoutMs: number;
    minRequestSpacingMs: number;
    maxRetainedRecords: number;
    confirmationIntervalMs: number;
    maxRetries: 1;
  };
}>;
export type SourceSettings = z.infer<typeof sourceSettingsSchema>;
