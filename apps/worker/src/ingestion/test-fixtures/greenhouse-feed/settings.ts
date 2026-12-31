import type { SourcePolicy } from '@job-scout/core';
import type { SettingsFor } from '../../config.ts';

export const greenhouseTestPolicy: SourcePolicy = {
  source: 'greenhouse',
  revision: 'greenhouse-test-v1',
  references: ['https://developers.greenhouse.io/job-board.html'],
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
    name: 'Greenhouse',
    url: 'https://www.greenhouse.com/',
  },
  retention: 'greenhouse_curated',
  retainNonIdentifyingAggregates: true,
};

export const greenhouseTestSettings: SettingsFor<'greenhouse'> = {
  source: 'greenhouse',
  enabled: true,
  policy: greenhouseTestPolicy,
  hostname: 'boards-api.greenhouse.io',
  feedEndpoint: 'https://boards-api.greenhouse.io/v1/boards',
  filters: {
    boards: ['acmecloud', 'example-platform'],
  },
  budgets: {
    maxPages: 10,
    maxRecords: 100,
    maxFeedAttempts: 20,
    maxStatusAttempts: 0,
    maxAttempts: 20,
    maxFeedBodyBytes: 4 * 1024 ** 2,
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

export function makeGreenhouseJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 10042,
    internal_job_id: 5001,
    title: 'Senior Backend Engineer (TypeScript)',
    company_name: 'Acme Cloud GmbH',
    location: { name: 'Berlin, Germany (Hybrid)' },
    absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/10042',
    content: '&lt;p&gt;Build Node.js and TypeScript services.&lt;/p&gt;',
    departments: [{ id: 1, name: 'Engineering' }],
    language: 'en',
    first_published: '2026-12-20T09:00:00-05:00',
    updated_at: '2026-12-28T14:30:00-05:00',
    ...overrides,
  };
}

export function encodeGreenhouseEnvelope(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

export interface GreenhouseDepartmentFixture {
  readonly id?: number | null;
  readonly name?: string;
  readonly jobs: readonly unknown[];
}

export function makeGreenhouseDepartmentsEnvelope(
  departments: readonly GreenhouseDepartmentFixture[],
) {
  return {
    departments: departments.map((department, index) => ({
      id: department.id === undefined ? index + 1 : department.id,
      name: department.name ?? 'Engineering',
      jobs: department.jobs,
    })),
  };
}
