import type { SourcePolicy } from '@job-scout/core';
import type { SettingsFor } from '../../config.ts';

export const ashbyTestPolicy: SourcePolicy = {
  source: 'ashby',
  revision: 'ashby-test-v1',
  references: ['https://developers.ashbyhq.com/docs/public-job-posting-api'],
  verifiedOn: '2026-12-30',
  validUntil: '2027-12-30T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: {
    name: 'Ashby',
    url: 'https://www.ashbyhq.com/',
  },
  retention: 'ashby_curated',
  retainNonIdentifyingAggregates: true,
};

export const ashbyTestSettings: SettingsFor<'ashby'> = {
  source: 'ashby',
  enabled: true,
  policy: ashbyTestPolicy,
  hostname: 'api.ashbyhq.com',
  feedEndpoint: 'https://api.ashbyhq.com/posting-api/job-board',
  filters: {
    boards: ['acme-cloud', 'example.io'],
  },
  budgets: {
    maxPages: 10,
    maxRecords: 100,
    maxFeedAttempts: 20,
    maxStatusAttempts: 0,
    maxAttempts: 20,
    maxFeedBodyBytes: 8 * 1024 ** 2,
    maxStatusBodyBytes: 0,
    maxFeedBytes: 64 * 1024 ** 2,
    maxStatusBytes: 0,
    maxBytes: 64 * 1024 ** 2,
    maxElapsedMs: 360_000,
    feedElapsedMs: 300_000,
    attemptTimeoutMs: 15_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

export function makeAshbyJob(overrides: Record<string, unknown> = {}) {
  return {
    id: '8f3c2d10-4b7a-4e91-9a12-123456789abc',
    title: 'Senior Backend Engineer (TypeScript)',
    department: 'Engineering',
    team: 'Platform',
    employmentType: 'FullTime',
    location: 'Berlin, Germany',
    secondaryLocations: [{ location: 'Remote - Europe' }],
    publishedAt: '2026-12-28T10:15:00.000+00:00',
    isListed: true,
    isRemote: true,
    workplaceType: 'Remote',
    jobUrl:
      'https://jobs.ashbyhq.com/acme-cloud/8f3c2d10-4b7a-4e91-9a12-123456789abc',
    applyUrl:
      'https://jobs.ashbyhq.com/acme-cloud/8f3c2d10-4b7a-4e91-9a12-123456789abc/application',
    descriptionPlain: 'Build TypeScript and Node.js backend services.',
    descriptionHtml: '<p>Build TypeScript and Node.js backend services.</p>',
    ...overrides,
  };
}

export function encodeAshbyEnvelope(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}
