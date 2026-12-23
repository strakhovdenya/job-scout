import type { SettingsFor } from '../../config.ts';

export const himalayasTestSettings: SettingsFor<'himalayas'> = {
  source: 'himalayas',
  enabled: true,
  policy: {
    source: 'himalayas',
    revision: 'himalayas-test-v1',
    references: ['https://himalayas.app/terms'],
    verifiedOn: '2026-12-23',
    validUntil: '2027-12-23T00:00:00.000Z',
    scope: 'private_local',
    collect: 'allowed',
    status: 'allowed',
    store: 'allowed',
    display: 'allowed',
    measure: 'allowed',
    export: 'blocked',
    ai: 'blocked',
    attribution: {
      name: 'Himalayas',
      url: 'https://himalayas.app/',
    },
    retention: 'himalayas_expiring',
    retainNonIdentifyingAggregates: true,
  },
  hostname: 'himalayas.app',
  feedEndpoint: 'https://himalayas.app/jobs/api/search',
  filters: {
    count: 20,
    q: 'typescript',
    country: 'DE',
    sort: 'recent',
  },
  budgets: {
    maxPages: 2,
    maxRecords: 40,
    maxFeedAttempts: 4,
    maxStatusAttempts: 0,
    maxAttempts: 4,
    maxFeedBodyBytes: 4 * 1024 ** 2,
    maxStatusBodyBytes: 0,
    maxFeedBytes: 16 * 1024 ** 2,
    maxStatusBytes: 0,
    maxBytes: 16 * 1024 ** 2,
    maxElapsedMs: 210_000,
    feedElapsedMs: 90_000,
    attemptTimeoutMs: 30_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 300,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

export function makeHimalayasJob(overrides: Record<string, unknown> = {}) {
  return {
    guid: 'https://himalayas.app/companies/acme-labs/jobs/senior-typescript-engineer',
    title: 'Senior TypeScript Engineer',
    companyName: 'Acme Labs',
    companySlug: 'acme-labs',
    description:
      '<p>Build Node.js and TypeScript APIs remotely from Germany.</p>',
    excerpt: 'Build Node.js and TypeScript APIs remotely.',
    employmentType: 'Full Time',
    seniority: ['Senior'],
    locationRestrictions: ['DE', 'AT'],
    timezoneRestrictions: [1, 2],
    pubDate: 1_766_500_000,
    expiryDate: 1_769_000_000,
    applicationLink:
      'https://himalayas.app/companies/acme-labs/jobs/senior-typescript-engineer',
    ...overrides,
  };
}

export function encodeHimalayasEnvelope(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}
