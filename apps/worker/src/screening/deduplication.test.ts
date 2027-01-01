import {
  deriveRecordId,
  type IngestedVacancy,
  type SourceKey,
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import { deduplicateByVacancy } from './deduplication.ts';

function defaultUrlForSource(source: SourceKey, externalId: string): string {
  if (source === 'jobicy') {
    return `https://jobicy.com/jobs/${externalId}`;
  }
  if (source === 'greenhouse') {
    const [boardToken = 'acmecloud', jobId = '10042'] = externalId.split(':');
    return `https://boards.greenhouse.io/${boardToken}/jobs/${jobId}`;
  }
  if (source === 'ashby') {
    const [boardName = 'acme-cloud', jobId = 'job-1'] = externalId.split(':');
    return `https://jobs.ashbyhq.com/${boardName}/${jobId}`;
  }
  if (source === 'lever') {
    const [site = 'acme-eu', jobId = 'posting-1'] = externalId.split(':');
    return `https://jobs.eu.lever.co/${site}/${jobId}`;
  }
  return externalId;
}

function defaultOriginForSource(
  source: SourceKey,
): Pick<IngestedVacancy['origin'], 'sourceName' | 'attributionUrl'> {
  if (source === 'jobicy') {
    return { sourceName: 'Jobicy', attributionUrl: 'https://jobicy.com/' };
  }
  if (source === 'greenhouse') {
    return {
      sourceName: 'Greenhouse',
      attributionUrl: 'https://boards.greenhouse.io/',
    };
  }
  if (source === 'ashby') {
    return {
      sourceName: 'Ashby',
      attributionUrl: 'https://www.ashbyhq.com/',
    };
  }
  if (source === 'lever') {
    return {
      sourceName: 'Lever',
      attributionUrl: 'https://www.lever.co/',
    };
  }
  return {
    sourceName: 'Himalayas',
    attributionUrl: 'https://himalayas.app/',
  };
}

function defaultAvailabilityForSource(
  source: SourceKey,
): IngestedVacancy['availability'] {
  if (source === 'greenhouse' || source === 'ashby' || source === 'lever') {
    return {
      state: 'unknown',
      reason: 'unchecked',
      checkedAt: null,
      providerCheckedAt: null,
    };
  }
  return {
    state: 'open',
    reason: source === 'jobicy' ? 'jobicy_active' : 'himalayas_200',
    checkedAt: '2026-12-23T12:00:00.000Z',
    providerCheckedAt: source === 'jobicy' ? '2026-12-23T12:00:00.000Z' : null,
  };
}

function makeVacancy(
  source: SourceKey,
  externalId: string,
  overrides: {
    title?: string;
    employerName?: string;
    url?: string;
    description?: string | null;
    workLocation?: IngestedVacancy['content']['workLocation'];
    destinationKind?: 'employer_ats' | 'aggregator';
  } = {},
): { vacancy: IngestedVacancy } {
  const url = overrides.url ?? defaultUrlForSource(source, externalId);
  const origin = defaultOriginForSource(source);
  const description: IngestedVacancy['content']['description'] =
    overrides.description === null
      ? {
          coverage: 'missing',
          format: null,
          original: null,
          text: null,
        }
      : {
          coverage: 'full_as_supplied',
          format: 'text',
          original:
            overrides.description ?? 'TypeScript backend engineer role.',
          text: overrides.description ?? 'TypeScript backend engineer role.',
        };
  const destinationKind =
    overrides.destinationKind ??
    (source === 'greenhouse' || source === 'ashby' || source === 'lever'
      ? 'employer_ats'
      : 'aggregator');
  return {
    vacancy: {
      identity: {
        source,
        externalId,
        recordId: deriveRecordId(source, externalId),
      },
      origin: {
        sourceName: origin.sourceName,
        listingUrl: url,
        attributionUrl: origin.attributionUrl,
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
      availability: defaultAvailabilityForSource(source),
      statusPendingReason: null,
      publishedAt: null,
      sourceUpdatedAt: null,
      expiresAt: null,
      diagnostics: [],
      content: {
        title: overrides.title ?? 'Senior TypeScript Engineer',
        employerName: overrides.employerName ?? 'Acme Labs',
        sourceEmployerKey: null,
        description,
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
          destination: { url, kind: destinationKind },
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

  it('prefers employer_ats Greenhouse record over aggregator repost and preserves alsoSeenOn', () => {
    const greenhouse = makeVacancy('greenhouse', 'acmecloud:10042', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: 'Build distributed TypeScript services for Acme Cloud.',
      destinationKind: 'employer_ats',
    });
    const himalayas = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-cloud/jobs/senior-typescript-engineer',
      {
        title: 'Senior TypeScript Engineer',
        employerName: 'Acme Cloud',
        workLocation: { kind: 'worldwide' },
        description:
          'Build distributed TypeScript services for Acme Cloud. Reposted via Himalayas aggregator with extra listing details.',
        destinationKind: 'aggregator',
      },
    );
    const jobicy = makeVacancy('jobicy', '202', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Germany' },
      description:
        'Build distributed TypeScript services for Acme Cloud. Reposted via Jobicy aggregator with extra listing details.',
      destinationKind: 'aggregator',
    });

    for (const pair of [
      [himalayas, greenhouse],
      [greenhouse, himalayas],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('greenhouse');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        greenhouse.vacancy.identity.recordId,
      );
      expect(
        result.items[0]?.vacancy.content.application.destination?.kind,
      ).toBe('employer_ats');
      expect(
        result.alsoSeenOn.get(greenhouse.vacancy.identity.recordId),
      ).toEqual(['himalayas']);
      expect(result.alsoSeenOn.has(himalayas.vacancy.identity.recordId)).toBe(
        false,
      );
    }

    for (const pair of [
      [jobicy, greenhouse],
      [greenhouse, jobicy],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('greenhouse');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        greenhouse.vacancy.identity.recordId,
      );
      expect(
        result.alsoSeenOn.get(greenhouse.vacancy.identity.recordId),
      ).toEqual(['jobicy']);
      expect(result.alsoSeenOn.has(jobicy.vacancy.identity.recordId)).toBe(
        false,
      );
    }

    const mergedAll = deduplicateByVacancy([jobicy, himalayas, greenhouse]);
    expect(mergedAll.items).toHaveLength(1);
    expect(mergedAll.removedCount).toBe(2);
    expect(mergedAll.items[0]?.vacancy.identity.source).toBe('greenhouse');
    expect(
      mergedAll.alsoSeenOn.get(greenhouse.vacancy.identity.recordId),
    ).toEqual(['himalayas', 'jobicy']);
  });

  it('does not let missing-description employer_ats override full-description aggregator record', () => {
    const greenhouseMissing = makeVacancy('greenhouse', 'acmecloud:10043', {
      title: 'Platform Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: null,
      destinationKind: 'employer_ats',
    });
    const himalayasFull = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-cloud/jobs/platform-engineer',
      {
        title: 'Platform Engineer',
        employerName: 'Acme Cloud',
        workLocation: { kind: 'wording', text: 'Berlin, Germany' },
        description:
          'Own cloud infrastructure and CI/CD pipelines using TypeScript and Terraform.',
        destinationKind: 'aggregator',
      },
    );
    const jobicyFull = makeVacancy('jobicy', '203', {
      title: 'Platform Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description:
        'Own cloud infrastructure and CI/CD pipelines using TypeScript and Terraform.',
      destinationKind: 'aggregator',
    });

    for (const pair of [
      [himalayasFull, greenhouseMissing],
      [greenhouseMissing, himalayasFull],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('himalayas');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        himalayasFull.vacancy.identity.recordId,
      );
      expect(
        result.alsoSeenOn.get(himalayasFull.vacancy.identity.recordId),
      ).toEqual(['greenhouse']);
      expect(
        result.alsoSeenOn.has(greenhouseMissing.vacancy.identity.recordId),
      ).toBe(false);
    }

    for (const pair of [
      [jobicyFull, greenhouseMissing],
      [greenhouseMissing, jobicyFull],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('jobicy');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        jobicyFull.vacancy.identity.recordId,
      );
      expect(
        result.alsoSeenOn.get(jobicyFull.vacancy.identity.recordId),
      ).toEqual(['greenhouse']);
      expect(
        result.alsoSeenOn.has(greenhouseMissing.vacancy.identity.recordId),
      ).toBe(false);
    }
  });

  it('prefers Ashby employer_ats record with description over aggregator duplicate and preserves alsoSeenOn', () => {
    const ashby = makeVacancy('ashby', 'acme-cloud:8f3c2d10', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: 'Build distributed TypeScript services for Acme Cloud.',
      destinationKind: 'employer_ats',
    });
    const himalayas = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-cloud/jobs/senior-typescript-engineer',
      {
        title: 'Senior TypeScript Engineer',
        employerName: 'Acme Cloud',
        workLocation: { kind: 'worldwide' },
        description:
          'Build distributed TypeScript services for Acme Cloud. Reposted via Himalayas aggregator with extra listing details.',
        destinationKind: 'aggregator',
      },
    );
    const jobicy = makeVacancy('jobicy', '302', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Germany' },
      description:
        'Build distributed TypeScript services for Acme Cloud. Reposted via Jobicy aggregator with extra listing details.',
      destinationKind: 'aggregator',
    });

    for (const pair of [
      [himalayas, ashby],
      [ashby, himalayas],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('ashby');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        ashby.vacancy.identity.recordId,
      );
      expect(
        result.items[0]?.vacancy.content.application.destination?.kind,
      ).toBe('employer_ats');
      expect(result.alsoSeenOn.get(ashby.vacancy.identity.recordId)).toEqual([
        'himalayas',
      ]);
      expect(result.alsoSeenOn.has(himalayas.vacancy.identity.recordId)).toBe(
        false,
      );
    }

    for (const pair of [
      [jobicy, ashby],
      [ashby, jobicy],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('ashby');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        ashby.vacancy.identity.recordId,
      );
      expect(result.alsoSeenOn.get(ashby.vacancy.identity.recordId)).toEqual([
        'jobicy',
      ]);
      expect(result.alsoSeenOn.has(jobicy.vacancy.identity.recordId)).toBe(
        false,
      );
    }

    const mergedAll = deduplicateByVacancy([jobicy, himalayas, ashby]);
    expect(mergedAll.items).toHaveLength(1);
    expect(mergedAll.removedCount).toBe(2);
    expect(mergedAll.items[0]?.vacancy.identity.source).toBe('ashby');
    expect(mergedAll.alsoSeenOn.get(ashby.vacancy.identity.recordId)).toEqual([
      'himalayas',
      'jobicy',
    ]);

    const ashbyMissingDesc = makeVacancy('ashby', 'acme-cloud:missing-desc', {
      title: 'Platform Engineer',
      employerName: 'Acme Cloud',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: null,
      destinationKind: 'employer_ats',
    });
    const himalayasWithDesc = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-cloud/jobs/platform-engineer',
      {
        title: 'Platform Engineer',
        employerName: 'Acme Cloud',
        workLocation: { kind: 'wording', text: 'Berlin, Germany' },
        description:
          'Own cloud infrastructure and CI/CD pipelines using TypeScript and Terraform.',
        destinationKind: 'aggregator',
      },
    );
    const missingDescResult = deduplicateByVacancy([
      ashbyMissingDesc,
      himalayasWithDesc,
    ]);
    expect(missingDescResult.items).toHaveLength(1);
    expect(missingDescResult.removedCount).toBe(1);
    expect(missingDescResult.items[0]?.vacancy.identity.source).toBe(
      'himalayas',
    );
    expect(
      missingDescResult.alsoSeenOn.get(
        himalayasWithDesc.vacancy.identity.recordId,
      ),
    ).toEqual(['ashby']);
  });

  it('prefers Lever employer_ats record over aggregator duplicate and records alsoSeenOn', () => {
    const lever = makeVacancy('lever', 'acme-eu:a1b2c3d4', {
      title: 'Senior TypeScript Engineer',
      employerName: 'Acme EU',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: 'Build distributed TypeScript services for Acme EU.',
      destinationKind: 'employer_ats',
    });
    const himalayas = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-eu/jobs/senior-typescript-engineer',
      {
        title: 'Senior TypeScript Engineer',
        employerName: 'Acme EU',
        workLocation: { kind: 'worldwide' },
        description:
          'Build distributed TypeScript services for Acme EU. Reposted via Himalayas aggregator with extra listing details.',
        destinationKind: 'aggregator',
      },
    );

    for (const pair of [
      [himalayas, lever],
      [lever, himalayas],
    ] as const) {
      const result = deduplicateByVacancy(pair);
      expect(result.items).toHaveLength(1);
      expect(result.removedCount).toBe(1);
      expect(result.items[0]?.vacancy.identity.source).toBe('lever');
      expect(result.items[0]?.vacancy.identity.recordId).toBe(
        lever.vacancy.identity.recordId,
      );
      expect(
        result.items[0]?.vacancy.content.application.destination?.kind,
      ).toBe('employer_ats');
      expect(result.alsoSeenOn.get(lever.vacancy.identity.recordId)).toEqual([
        'himalayas',
      ]);
      expect(result.alsoSeenOn.has(himalayas.vacancy.identity.recordId)).toBe(
        false,
      );
    }

    const leverMissingDesc = makeVacancy('lever', 'acme-eu:missing-desc', {
      title: 'Platform Engineer',
      employerName: 'Acme EU',
      workLocation: { kind: 'wording', text: 'Berlin, Germany' },
      description: null,
      destinationKind: 'employer_ats',
    });
    const himalayasWithDesc = makeVacancy(
      'himalayas',
      'https://himalayas.app/companies/acme-eu/jobs/platform-engineer',
      {
        title: 'Platform Engineer',
        employerName: 'Acme EU',
        workLocation: { kind: 'wording', text: 'Berlin, Germany' },
        description:
          'Own cloud infrastructure and CI/CD pipelines using TypeScript and Terraform.',
        destinationKind: 'aggregator',
      },
    );
    const missingDescResult = deduplicateByVacancy([
      leverMissingDesc,
      himalayasWithDesc,
    ]);
    expect(missingDescResult.items).toHaveLength(1);
    expect(missingDescResult.removedCount).toBe(1);
    expect(missingDescResult.items[0]?.vacancy.identity.source).toBe(
      'himalayas',
    );
    expect(
      missingDescResult.alsoSeenOn.get(
        himalayasWithDesc.vacancy.identity.recordId,
      ),
    ).toEqual(['lever']);
  });
});
