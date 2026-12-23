import {
  deriveRecordId,
  type IngestedVacancy,
  type SourceKey,
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import { deduplicateByVacancy } from './deduplication.ts';

function makeVacancy(
  source: SourceKey,
  externalId: string,
  overrides: {
    title?: string;
    employerName?: string;
    url?: string;
    description?: string;
    workLocation?: IngestedVacancy['content']['workLocation'];
  } = {},
): { vacancy: IngestedVacancy } {
  const url =
    overrides.url ??
    (source === 'jobicy'
      ? `https://jobicy.com/jobs/${externalId}`
      : externalId);
  const text = overrides.description ?? 'TypeScript backend engineer role.';
  return {
    vacancy: {
      identity: {
        source,
        externalId,
        recordId: deriveRecordId(source, externalId),
      },
      origin: {
        sourceName: source === 'jobicy' ? 'Jobicy' : 'Himalayas',
        listingUrl: url,
        attributionUrl:
          source === 'jobicy'
            ? 'https://jobicy.com/'
            : 'https://himalayas.app/',
        policyRevision: 'test-v1',
        runId: '11111111-1111-4111-8111-111111111111',
      },
      observedAt: '2026-12-23T12:00:00.000Z',
      firstSeenAt: '2026-12-23T12:00:00.000Z',
      lastSeenAt: '2026-12-23T12:00:00.000Z',
      firstRunId: '11111111-1111-4111-8111-111111111111',
      lastRunId: '11111111-1111-4111-8111-111111111111',
      firstPublishedAt: null,
      firstSourceUpdatedAt: null,
      firstDedupKey: '0'.repeat(64),
      firstDedupFingerprint: `v1:${'0'.repeat(64)}`,
      lastSourceDateChangeAt: null,
      changedAt: null,
      changeFields: [],
      lastStatusAttemptAt: null,
      deleteAt: '2026-12-30T12:00:00.000Z',
      revision: 1,
      contentHash: '0'.repeat(64),
      duplicate: null,
      noveltyEvidence: {
        pair: null,
        bucketPending: false,
      },
      review: null,
      availability: {
        state: 'open',
        reason: source === 'jobicy' ? 'jobicy_active' : 'himalayas_200',
        checkedAt: '2026-12-23T12:00:00.000Z',
        providerCheckedAt:
          source === 'jobicy' ? '2026-12-23T12:00:00.000Z' : null,
      },
      statusPendingReason: null,
      publishedAt: null,
      sourceUpdatedAt: null,
      expiresAt: null,
      diagnostics: [],
      content: {
        title: overrides.title ?? 'Senior TypeScript Engineer',
        employerName: overrides.employerName ?? 'Acme Labs',
        sourceEmployerKey: null,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: text,
          text,
        },
        locationText: 'Germany',
        workLocation: overrides.workLocation ?? {
          kind: 'wording',
          text: 'Germany',
        },
        timezones: { kind: 'unknown' },
        employerCountry: { kind: 'unknown' },
        postingLanguage: { kind: 'unknown' },
        requiredLanguages: { kind: 'unknown' },
        contractualEligibility: { kind: 'unknown' },
        employmentTypes: null,
        seniority: null,
        application: {
          destination: { url, kind: 'aggregator' },
          applicationEmail: null,
          generalContactEmail: null,
        },
      },
    },
  };
}

describe('cross-source deduplication', () => {
  it('merges same company and title across jobicy and himalayas, preferring structured geography', () => {
    const jobicy = makeVacancy('jobicy', '101', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme Labs',
      workLocation: { kind: 'wording', text: 'Germany' },
    });
    const himalayas = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-labs/jobs/senior-typescript-engineer',
      {
        title: 'Senior TypeScript Engineer!',
        employerName: '  Acme   Labs ',
        workLocation: { kind: 'countries', values: ['DE'] },
      },
    );
    const result = deduplicateByVacancy([jobicy, himalayas]);
    expect(result.items).toHaveLength(1);
    expect(result.removedCount).toBe(1);
    expect(result.items[0]?.vacancy.identity.source).toBe('himalayas');
    expect(result.alsoSeenOn.get(himalayas.vacancy.identity.recordId)).toEqual([
      'jobicy',
    ]);
  });

  it('does not deduplicate distinct roles from the same company', () => {
    const backend = makeVacancy('jobicy', '101', {
      title: 'Backend Engineer',
      employerName: 'Acme Labs',
    });
    const frontend = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-labs/jobs/frontend-engineer',
      {
        title: 'Frontend Engineer',
        employerName: 'Acme Labs',
      },
    );
    const result = deduplicateByVacancy([backend, frontend]);
    expect(result.items).toHaveLength(2);
    expect(result.removedCount).toBe(0);
  });
});
