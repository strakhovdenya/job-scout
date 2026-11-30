import { createHash } from 'node:crypto';
import type {
  FetchedDelta,
  IngestionRun,
  SourceRunResult,
  VacancyObservation,
} from '@job-scout/core';
import type { RunConclusion } from '../repository.ts';

export const datasetId = '3173e788-c529-4027-84c6-b3957b8651fb';
export const leaseToken = '530735e9-e0ef-48b9-907a-80ae8bca07c4';
export const firstRunId = '68c4036e-0db4-4c8d-8fba-cd93a30ec447';
export const instant = '2026-11-30T10:00:00.000Z';
export const knownWait = '2026-11-30T10:00:06.000Z';

export const noFetched: FetchedDelta = {
  pages: 0,
  recordsReturned: 0,
  validatedFeedObservations: 0,
  invalidItems: 0,
  repeatItems: 0,
};

export const noCommitted = {
  newRecords: 0,
  modifiedRecords: 0,
  unchangedRecords: 0,
  dateOnlyRecords: 0,
  duplicatePairs: 0,
  openChecks: 0,
  closedChecks: 0,
  unknownChecks: 0,
};

export const runningSource: SourceRunResult = {
  ...noFetched,
  ...noCommitted,
  source: 'jobicy',
  effectiveSettings: {
    kind: 'fixture_ready',
    enabled: true,
    policyState: 'allowed',
    policyRevision: 'fixture-r4',
    blockReason: null,
    snapshot: {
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
        maxFeedBodyBytes: 4194304,
        maxStatusBodyBytes: 32768,
        maxFeedBytes: 16777216,
        maxStatusBytes: 1835008,
        maxBytes: 18612224,
        maxElapsedMs: 210000,
        feedElapsedMs: 30000,
        attemptTimeoutMs: 4000,
        minRequestSpacingMs: 1000,
        maxRetainedRecords: 2800,
        confirmationIntervalMs: 86400000,
        maxRetries: 1,
      },
      policy: {
        references: ['https://jobicy.com/jobs-rss-feed'],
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
        retention: 'jobicy_pilot',
        retainNonIdentifyingAggregates: false,
      },
    },
  },
  collectionOutcome: 'not_applicable',
  statusOutcome: 'not_applicable',
  stopCodes: [],
  feedAttempts: 0,
  statusAttempts: 0,
  retryAttempts: 0,
  feedBytes: 0,
  statusBytes: 0,
  pendingStatusCount: 0,
  deferredFeedCount: 0,
  accountingIncomplete: false,
};

export function runSeed(id = firstRunId, startedAt = instant): IngestionRun {
  return {
    id,
    mode: 'offline',
    startedAt,
    endedAt: null,
    pilotId: null,
    slotId: null,
    result: 'running',
    sources: [runningSource],
  };
}

export const successfulFinish: RunConclusion = {
  kind: 'finish',
  sources: [
    {
      source: 'jobicy',
      collection: { outcome: 'success', errorClass: null },
      status: { outcome: 'not_applicable', errorClass: null },
      feedRemainder: 'known',
      stopCodes: ['exhausted'],
    },
  ],
};

export function fixtureObservation(
  runId = firstRunId,
  externalId = '17',
): VacancyObservation {
  return {
    identity: {
      source: 'jobicy',
      externalId,
      recordId: createHash('sha256')
        .update(JSON.stringify(['jobicy', externalId]))
        .digest('hex'),
    },
    origin: {
      sourceName: 'Jobicy',
      listingUrl: null,
      attributionUrl: 'https://jobicy.com/',
      policyRevision: 'fixture-r4',
      runId,
    },
    observedAt: instant,
    publishedAt: '2026-11-28T09:00:00.000Z',
    sourceUpdatedAt: '2026-11-29T09:00:00.000Z',
    expiresAt: null,
    diagnostics: [],
    content: {
      title: 'Platform (C++) / Reliability',
      employerName: 'Café Signals GmbH',
      sourceEmployerKey: 'signals-fixture',
      description: {
        coverage: 'full_as_supplied',
        format: 'html',
        original:
          '<p>Design reliable systems. Privacy Notice: synthetic only.</p>',
        text: 'Design reliable systems. Privacy Notice: synthetic only.',
      },
      locationText: null,
      workLocation: { kind: 'countries', values: ['PL', 'DE'] },
      timezones: { kind: 'offsets', hours: [2, 1] },
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: ['Part-time', 'Full-time'],
      seniority: [],
      application: {
        destination: {
          kind: 'employer_ats',
          url: 'https://apply.example/jobs/17?team=platform#details',
        },
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
  };
}

// Fixture inputs contain only validated JSON values. Sort raw UTF-16 keys at every depth.
export function canonicalFixtureJson(value: unknown): string {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalFixtureJson).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    entries.sort(([left], [right]) => {
      if (left === right) {
        return 0;
      }
      return left < right ? -1 : 1;
    });
    return (
      '{' +
      entries
        .map(
          ([key, field]) =>
            JSON.stringify(key) + ':' + canonicalFixtureJson(field),
        )
        .join(',') +
      '}'
    );
  }
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    throw new Error('Expected a JSON fixture value');
  }
  return JSON.stringify(value);
}

export function hashFixture(value: unknown): string {
  return createHash('sha256')
    .update(canonicalFixtureJson(value), 'utf8')
    .digest('hex');
}
