import {
  deriveRecordId,
  type IngestedVacancy,
  type SourceKey,
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import { prefilterCandidates } from './prefilter.ts';

function makeCandidate(
  source: SourceKey,
  externalId: string,
  overrides: {
    title: string;
    locationText?: string | null;
    workLocation?: IngestedVacancy['content']['workLocation'];
  },
): { readonly vacancy: IngestedVacancy } {
  let url: string;
  if (source === 'greenhouse') {
    url = `https://boards.greenhouse.io/acmecloud/jobs/${externalId.split(':')[1] ?? '1000'}`;
  } else if (source === 'jobicy') {
    url = `https://jobicy.com/jobs/${externalId}`;
  } else {
    url = externalId;
  }
  return {
    vacancy: {
      identity: {
        source,
        externalId,
        recordId: deriveRecordId(source, externalId),
      },
      origin: {
        sourceName: source,
        listingUrl: url,
        attributionUrl: 'https://example.com/',
        policyRevision: 'prefilter-test-v1',
        runId: '11111111-1111-4111-8111-111111111111',
      },
      observedAt: '2026-12-30T12:00:00.000Z',
      firstSeenAt: '2026-12-30T12:00:00.000Z',
      lastSeenAt: '2026-12-30T12:00:00.000Z',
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
      deleteAt: '2027-01-06T12:00:00.000Z',
      revision: 1,
      contentHash: '0'.repeat(64),
      duplicate: null,
      noveltyEvidence: { pair: null, bucketPending: false },
      review: null,
      availability: {
        state: 'unknown',
        reason: 'unchecked',
        checkedAt: null,
        providerCheckedAt: null,
      },
      statusPendingReason: null,
      publishedAt: null,
      sourceUpdatedAt: null,
      expiresAt: null,
      diagnostics: [],
      content: {
        title: overrides.title,
        employerName: 'Acme Cloud',
        sourceEmployerKey: source === 'greenhouse' ? 'acmecloud' : null,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: 'TypeScript backend role.',
          text: 'TypeScript backend role.',
        },
        locationText:
          overrides.locationText === undefined
            ? 'Berlin, Germany'
            : overrides.locationText,
        workLocation: overrides.workLocation ?? {
          kind: 'wording',
          text: 'Berlin, Germany',
        },
        timezones: { kind: 'unknown' },
        employerCountry: { kind: 'unknown' },
        postingLanguage: { kind: 'unknown' },
        requiredLanguages: { kind: 'unknown' },
        contractualEligibility: { kind: 'unknown' },
        employmentTypes: null,
        seniority: null,
        application: {
          destination: {
            url,
            kind: source === 'greenhouse' ? 'employer_ats' : 'aggregator',
          },
          applicationEmail: null,
          generalContactEmail: null,
        },
      },
    },
  };
}

describe('prefilterCandidates', () => {
  it('excludes matching titles across all sources with token-boundary safety and fail-open locations', () => {
    const candidates = [
      // Excluded by title across all 3 sources
      makeCandidate('greenhouse', 'acmecloud:101', {
        title: 'Lead RF Test & Integration Engineer',
        locationText: 'Berlin, Germany',
      }),
      makeCandidate('greenhouse', 'acmecloud:102', {
        title: 'Data Scientist, Enterprise Analytics',
        locationText: 'Munich, Germany',
      }),
      makeCandidate(
        'himalayas',
        'https://himalayas.app/companies/acme/jobs/principal-engineer',
        {
          title: 'Principal Software Engineer',
          locationText: 'Remote, Europe',
        },
      ),
      makeCandidate('jobicy', '104', {
        title: 'Solutions Architect (Cloud)',
        locationText: 'Germany',
      }),
      // Excluded by non-target location
      makeCandidate('greenhouse', 'acmecloud:105', {
        title: 'Senior TypeScript Engineer',
        locationText: 'San Francisco, CA, United States',
        workLocation: {
          kind: 'wording',
          text: 'San Francisco, CA, United States',
        },
      }),
      // Kept: short tokens 'rf' and 'vp' must NOT match substrings in 'Performance' or 'DevOps'
      makeCandidate('greenhouse', 'acmecloud:201', {
        title: 'Performance Engineer (TypeScript)',
        locationText: 'Barcelona, Spain; Berlin, Germany',
        workLocation: {
          kind: 'wording',
          text: 'Barcelona, Spain; Berlin, Germany',
        },
      }),
      makeCandidate('jobicy', '202', {
        title: 'Senior DevOps & Full-Stack Engineer',
        locationText: 'Remote',
        workLocation: { kind: 'worldwide' },
      }),
      // Kept: unknown / missing location must pass fail-open
      makeCandidate(
        'himalayas',
        'https://himalayas.app/companies/acme/jobs/backend-unknown-loc',
        {
          title: 'Backend Engineer (Node.js)',
          locationText: null,
          workLocation: { kind: 'unknown' },
        },
      ),
      // Kept: structured country code matches keyword
      makeCandidate('jobicy', '204', {
        title: 'Fullstack Engineer',
        locationText: null,
        workLocation: { kind: 'countries', values: ['DE'] },
      }),
    ];

    const result = prefilterCandidates(candidates, {
      titleExcludeKeywords: [
        'principal',
        'architect',
        'data scientist',
        'rf',
        'vp',
      ],
      locationIncludeKeywords: ['germany', 'berlin', 'europe', 'remote', 'de'],
    });

    expect(result.prefilteredCount).toBe(5);
    expect(
      result.items.map((entry) => entry.vacancy.identity.externalId),
    ).toStrictEqual([
      'acmecloud:201',
      '202',
      'https://himalayas.app/companies/acme/jobs/backend-unknown-loc',
      '204',
    ]);

    // Undefined prefilter is a complete no-op
    const passthrough = prefilterCandidates(candidates, undefined);
    expect(passthrough.prefilteredCount).toBe(0);
    expect(passthrough.items).toHaveLength(candidates.length);
  });

  it('filters candidates by titleIncludeKeywords alongside titleExcludeKeywords with token-boundary safety', () => {
    const candidates = [
      // Kept: matches titleIncludeKeywords ('engineer'), not excluded, valid location
      makeCandidate('greenhouse', 'acmecloud:301', {
        title: 'Senior TypeScript Engineer',
        locationText: 'Berlin, Germany',
      }),
      // Kept: matches short token 'go' on token boundary across himalayas, fail-open location
      makeCandidate(
        'himalayas',
        'https://himalayas.app/companies/acme/jobs/go-backend',
        {
          title: 'Go Backend Specialist',
          locationText: null,
          workLocation: { kind: 'unknown' },
        },
      ),
      // Kept: matches 'developer' across jobicy, worldwide location
      makeCandidate('jobicy', '303', {
        title: 'Full-Stack Developer',
        locationText: 'Remote',
        workLocation: { kind: 'worldwide' },
      }),
      // Excluded: non-engineering roles failing titleIncludeKeywords
      makeCandidate('greenhouse', 'acmecloud:304', {
        title: 'Warehouse Operator',
        locationText: 'Berlin, Germany',
      }),
      makeCandidate('greenhouse', 'acmecloud:305', {
        title: 'Payroll Team Lead',
        locationText: 'Munich, Germany',
      }),
      makeCandidate('jobicy', '306', {
        title: 'Growth Analyst',
        locationText: 'Remote',
        workLocation: { kind: 'worldwide' },
      }),
      // Excluded: short token 'go' must NOT match substrings in 'Chicago' or 'Cargo'
      makeCandidate('greenhouse', 'acmecloud:307', {
        title: 'Cargo Operations Manager',
        locationText: 'Berlin, Germany',
      }),
      // Excluded: matches titleIncludeKeywords ('engineer') AND titleExcludeKeywords ('principal' / 'rf')
      makeCandidate(
        'himalayas',
        'https://himalayas.app/companies/acme/jobs/principal-engineer',
        {
          title: 'Principal Backend Engineer',
          locationText: 'Remote, Europe',
        },
      ),
      makeCandidate('greenhouse', 'acmecloud:309', {
        title: 'Lead RF Test & Integration Engineer',
        locationText: 'Berlin, Germany',
      }),
      // Excluded: matches titleIncludeKeywords ('engineer') but fails locationIncludeKeywords
      makeCandidate('greenhouse', 'acmecloud:310', {
        title: 'Backend Engineer',
        locationText: 'Austin, TX, United States',
        workLocation: {
          kind: 'wording',
          text: 'Austin, TX, United States',
        },
      }),
    ];

    const filtered = prefilterCandidates(candidates, {
      titleIncludeKeywords: ['engineer', 'developer', 'go'],
      titleExcludeKeywords: ['principal', 'rf'],
      locationIncludeKeywords: ['germany', 'remote', 'europe'],
    });

    expect(filtered.prefilteredCount).toBe(7);
    expect(
      filtered.items.map((entry) => entry.vacancy.identity.externalId),
    ).toStrictEqual([
      'acmecloud:301',
      'https://himalayas.app/companies/acme/jobs/go-backend',
      '303',
    ]);

    // Empty titleIncludeKeywords is a no-op (keeps non-excluded roles)
    const emptyInclude = prefilterCandidates(candidates.slice(0, 5), {
      titleIncludeKeywords: [],
    });
    expect(emptyInclude.prefilteredCount).toBe(0);
    expect(emptyInclude.items).toHaveLength(5);
  });
});
