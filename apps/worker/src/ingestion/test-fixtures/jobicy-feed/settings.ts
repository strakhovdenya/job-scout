import type { SourcePolicy } from '@job-scout/core';
import type { SettingsFor } from '../../config.ts';

export const observedAt = '2026-11-30T10:00:00.000Z';
export const runId = '6e35a436-b8a7-4c9c-a6f5-21cf501f1066';
export const policyRevision = 'synthetic-policy-8';

export const fixturePolicy: SourcePolicy = {
  source: 'jobicy',
  revision: policyRevision,
  references: [
    'https://jobicy.com/terms-and-conditions?fixture=private-query#private-fragment',
    'https://jobicy.com/jobs-rss-feed',
  ],
  verifiedOn: '2026-11-29',
  validUntil: '2026-12-07T10:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
  retention: 'jobicy_pilot',
  retainNonIdentifyingAggregates: false,
};

export const fixtureSettings: SettingsFor<'jobicy'> = {
  source: 'jobicy',
  enabled: true,
  policy: fixturePolicy,
  hostname: 'jobicy.com',
  feedEndpoint: 'https://jobicy.com/api/jobs',
  statusEndpoint: 'https://jobicy.com/api/jobs/status',
  filters: {
    count: 50,
    geo: 'germany,europe,anywhere',
    industry: 'engineering',
  },
  budgets: {
    maxPages: 2,
    maxRecords: 100,
    maxFeedAttempts: 4,
    maxStatusAttempts: 56,
    maxAttempts: 60,
    maxFeedBodyBytes: 4 * 1024 ** 2,
    maxStatusBodyBytes: 32 * 1024,
    maxFeedBytes: 16 * 1024 ** 2,
    maxStatusBytes: 1.75 * 1024 ** 2,
    maxBytes: 17.75 * 1024 ** 2,
    maxElapsedMs: 210_000,
    feedElapsedMs: 30_000,
    attemptTimeoutMs: 4_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

export const fixtureEnv = {
  JOBSCOUT_ENV: 'local',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  GOOGLE_CLOUD_PROJECT: 'demo-jobicy-private-project',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8818',
  JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '1',
  JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '1234',
} as const;
