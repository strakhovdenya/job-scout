import {
  deriveRecordId,
  type SourcePolicy,
  type VacancyObservation,
} from '@job-scout/core';
import type { IngestionRepository, Lease } from '@job-scout/firestore';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveSourceSettings,
  type FeedPageInput,
  type SettingsFor,
} from '../../config.ts';
import type {
  AttemptInput,
  AttemptResult,
  DispatchResponse,
} from '../../http-contracts.ts';
import type { RunIngestionDeps } from '../../run-contracts.ts';
import { runFixtureFeed } from '../../run-feed.ts';
import type { SourceErrorCode } from '../../source-error.ts';
import { trackedCommand } from '../../test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from '../../test-fixtures/jobicy-run/fixture-runtime.ts';
import { readLeverPage } from './lever.ts';

const OBSERVED_AT = '2027-01-01T10:00:00.000Z';
const RUN_ID = '44444444-4444-4444-8444-444444444444';
const POLICY_REVISION = 'lever-test-v1';

const lease: Lease = {
  datasetId: '4173e788-c529-4027-84c6-b3957b8651fb',
  generation: 0,
  token: '630735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2027-01-01T10:30:00.000Z',
};

const leverTestPolicy: SourcePolicy = {
  source: 'lever',
  revision: POLICY_REVISION,
  references: [
    'https://github.com/lever/postings-api',
    'https://www.lever.co/legal/terms-of-service',
  ],
  verifiedOn: '2027-01-01',
  validUntil: '2028-01-01T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: {
    name: 'Lever',
    url: 'https://www.lever.co/',
  },
  retention: 'lever_curated',
  retainNonIdentifyingAggregates: true,
};

const leverTestSettings: SettingsFor<'lever'> = {
  source: 'lever',
  enabled: true,
  policy: leverTestPolicy,
  hostname: 'api.lever.co',
  feedEndpoint: 'https://api.lever.co/v0/postings',
  euHostname: 'api.eu.lever.co',
  euFeedEndpoint: 'https://api.eu.lever.co/v0/postings',
  filters: {
    boards: ['acme-global'],
    euBoards: ['acme-eu'],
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

const baseInput: FeedPageInput<'lever'> = {
  settings: leverTestSettings,
  cursor: null,
  remainingItems: 100,
  observedAt: OBSERVED_AT,
  runId: RUN_ID,
  policyRevision: POLICY_REVISION,
};

function makeLeverPosting(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a1b2c3d4-5e6f-4789-8abc-1234567890ef',
    text: 'Senior Backend Engineer (TypeScript)',
    categories: {
      commitment: 'Full-time',
      department: 'Engineering',
      team: 'Platform',
      location: 'Berlin, Germany',
      allLocations: ['Berlin, Germany', 'Remote - Europe'],
      level: 'Senior',
    },
    country: 'DE',
    workplaceType: 'remote',
    createdAt: 1_767_000_000_000,
    descriptionPlain: 'Build distributed TypeScript backend services.',
    description: '<p>Build distributed TypeScript backend services.</p>',
    lists: [
      {
        text: 'Requirements',
        content: '<li>5+ years with TypeScript and Node.js</li>',
      },
    ],
    additionalPlain: 'Flexible remote collaboration across EU timezones.',
    additional: '<p>Flexible remote collaboration across EU timezones.</p>',
    hostedUrl:
      'https://jobs.lever.co/acme-global/a1b2c3d4-5e6f-4789-8abc-1234567890ef',
    applyUrl:
      'https://jobs.lever.co/acme-global/a1b2c3d4-5e6f-4789-8abc-1234567890ef/apply',
    ...overrides,
  };
}

function encodeLeverPayload(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

function jsonAttempt(payload: unknown, headersAt: string): AttemptResult {
  const body = encodeLeverPayload(payload);
  return {
    kind: 'json_body',
    body,
    bytesRead: body.byteLength,
    response: { status: 200, headersAt, retryAfter: null },
  };
}

function rawAttempt(raw: string, headersAt: string): AttemptResult {
  const body = new TextEncoder().encode(raw);
  return {
    kind: 'json_body',
    body,
    bytesRead: body.byteLength,
    response: { status: 200, headersAt, retryAfter: null },
  };
}

function http404Attempt(headersAt: string): AttemptResult {
  return {
    kind: 'http_error',
    bytesRead: 0,
    response: { status: 404, headersAt, retryAfter: null },
  };
}

function createLeverFeedHarness(options: {
  boards?: readonly string[];
  euBoards?: readonly string[];
  respond: (
    url: string,
    attemptIndex: number,
    headersAt: string,
  ) => AttemptResult;
}) {
  const clock = { elapsedMs: 0 };
  const now = () =>
    new Date(Date.parse(OBSERVED_AT) + clock.elapsedMs).toISOString();
  const requests: { url: string; elapsedMs: number }[] = [];
  const committed: VacancyObservation[] = [];

  const settingsInput: SettingsFor<'lever'> = {
    ...leverTestSettings,
    filters: {
      ...(options.boards === undefined ? {} : { boards: [...options.boards] }),
      ...(options.euBoards === undefined
        ? {}
        : { euBoards: [...options.euBoards] }),
    },
  };

  const resolved = withRunFixture(runFixtureEnvironment, (runtime) =>
    resolveSourceSettings({
      runtime,
      source: 'lever',
      settings: settingsInput,
      now: now(),
    }),
  );
  if (resolved.kind !== 'fixture_ready') {
    throw new Error(`Expected fixture_ready settings, got ${resolved.kind}`);
  }

  const command = trackedCommand(420_000);
  const repository: IngestionRepository = {
    acquireLease: () => Promise.resolve({ ok: true, lease }),
    startRun: (_lease, run) => Promise.resolve({ kind: 'started', run }),
    releaseLease: () => Promise.resolve(),
    readHealth: () => Promise.resolve([]),
    reserveAttempt: ({
      runId,
      source,
      phase,
      requestOrdinal,
      attemptNumber,
      maxBodyBytes,
    }) =>
      Promise.resolve({
        ok: true,
        maxBodyBytes,
        attemptId: { runId, source, phase, requestOrdinal, attemptNumber },
      }),
    checkAttemptAdmission: () => Promise.resolve({ ok: true }),
    commitAttemptReceipt: ({ receipt }) =>
      Promise.resolve({
        kind: 'committed',
        delta: {
          feedBytes: receipt.bytesRead,
          statusBytes: 0,
          retryNotBefore: null,
        },
      }),
    commitObservations: ({ fetchedDelta, observations }) => {
      committed.push(...observations);
      return Promise.resolve({
        kind: 'committed',
        delta: {
          fetched: fetchedDelta,
          committed: {
            newRecords: observations.length,
            modifiedRecords: 0,
            unchangedRecords: 0,
            dateOnlyRecords: 0,
            duplicatePairs: 0,
            openChecks: 0,
            closedChecks: 0,
            unknownChecks: 0,
          },
          capacityDeferredRecords: 0,
        },
      });
    },
    finishRun: vi.fn<IngestionRepository['finishRun']>(),
    resumeCollection: vi.fn<IngestionRepository['resumeCollection']>(),
    listRuns: vi.fn<IngestionRepository['listRuns']>(),
  };

  const stubDispatchResponse: DispatchResponse = {
    status: 200,
    retryAfter: [],
    contentType: ['application/json'],
    contentEncoding: [],
    contentLength: [],
    body: {
      read: () => Promise.resolve(null),
      isExhausted: () => true,
      close: () => undefined,
    },
  };
  let callCount = 0;
  const deps: RunIngestionDeps = {
    repository,
    command,
    now,
    elapsedMs: () => clock.elapsedMs,
    createRunId: () => RUN_ID,
    sleep: (delayMs) => {
      clock.elapsedMs += delayMs;
      return Promise.resolve();
    },
    jitterMs: () => 0,
    runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
    attempt: async (input: AttemptInput) => {
      const admission = await input.authorizeAndStart(() =>
        Promise.resolve(stubDispatchResponse),
      );
      if (!admission.started) {
        return {
          kind: 'not_dispatched',
          reason: admission.reason,
          bytesRead: 0,
          response: null,
        };
      }
      callCount += 1;
      requests.push({ url: input.request.url, elapsedMs: clock.elapsedMs });
      return options.respond(input.request.url, callCount, now());
    },
  };

  return {
    deps,
    effective: resolved,
    requests,
    committed,
  };
}

describe('lever feed adapter', () => {
  it('iterates global and EU boards, applies candidate filters, and normalizes postings', async () => {
    const filteredSettings: SettingsFor<'lever'> = {
      ...leverTestSettings,
      filters: {
        boards: ['acme-global'],
        euBoards: ['acme-eu'],
        departmentIncludeKeywords: ['engineering', 'platform'],
        departmentExcludeKeywords: ['sales'],
        locationIncludeKeywords: ['germany', 'europe', 'de'],
        titleIncludeKeywords: ['engineer', 'ai'],
        titleExcludeKeywords: ['principal', 'rf'],
        seniorityExcludeKeywords: ['director', 'executive'],
      },
    };

    const seenRequests: { source: string; phase: string; url: string }[] = [];

    const globalBoardPayload = [
      // 1. Primary happy path: department, allLocations, title, and seniority all pass
      makeLeverPosting({
        id: 'posting-1',
        text: 'Senior Backend Engineer (TypeScript)',
        categories: {
          commitment: 'Full-time',
          department: 'Core Engineering',
          team: 'API',
          location: 'Remote - US',
          allLocations: ['Remote - US', 'Berlin, Germany'],
          level: 'Senior',
        },
        country: 'US',
        hostedUrl: 'https://jobs.lever.co/acme-global/posting-1',
      }),
      // 2. Excluded department wins even when team matches include keyword
      makeLeverPosting({
        id: 'posting-sales',
        text: 'Solutions Engineer',
        categories: {
          department: 'Enterprise Sales',
          team: 'Engineering',
          location: 'Berlin, Germany',
          level: 'Senior',
        },
      }),
      // 3. Non-matching department & team dropped
      makeLeverPosting({
        id: 'posting-legal',
        text: 'AI Policy Engineer',
        categories: {
          department: 'Legal',
          team: 'Compliance',
          location: 'Berlin, Germany',
          level: 'Mid',
        },
      }),
      // 4. Non-matching location & country dropped
      makeLeverPosting({
        id: 'posting-us-only',
        text: 'Senior Backend Engineer',
        categories: {
          department: 'Engineering',
          location: 'Austin, TX',
          allLocations: ['Austin, TX'],
          level: 'Senior',
        },
        country: 'US',
      }),
      // 5. Excluded title keyword drops matching role
      makeLeverPosting({
        id: 'posting-principal',
        text: 'Principal Backend Engineer',
        categories: {
          department: 'Engineering',
          location: 'Berlin, Germany',
          level: 'Principal',
        },
      }),
      // 6. Token boundary check: "ai" must not match inside "Email"
      makeLeverPosting({
        id: 'posting-email-boundary',
        text: 'Email Lifecycle Specialist',
        categories: {
          department: 'Platform',
          location: 'Berlin, Germany',
          level: 'Mid',
        },
      }),
      // 7. Excluded seniority via categories.level drops posting
      makeLeverPosting({
        id: 'posting-director',
        text: 'Engineering Lead & AI Engineer',
        categories: {
          department: 'Engineering',
          location: 'Berlin, Germany',
          level: 'Director',
        },
      }),
      // 8. Fail-open when department/team, location/allLocations/country, and level are missing;
      //    token boundary check: "rf" must not match "Performance"
      makeLeverPosting({
        id: 'posting-fail-open',
        text: 'Performance Engineer',
        categories: {},
        country: null,
        workplaceType: 'unspecified',
        hostedUrl: 'https://jobs.lever.co/acme-global/posting-fail-open',
      }),
      // 9. Matches departmentInclude via categories.team and locationInclude via country "DE"
      makeLeverPosting({
        id: 'posting-country-team',
        text: 'Applied AI Engineer',
        categories: {
          department: null,
          team: 'Cloud Platform',
          location: 'Remote',
          allLocations: [],
          level: null,
        },
        country: 'DE',
        hostedUrl: 'https://jobs.lever.co/acme-global/posting-country-team',
      }),
    ];

    const page1 = await readLeverPage(
      { ...baseInput, settings: filteredSettings, cursor: null },
      (request) => {
        seenRequests.push(request);
        return Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: encodeLeverPayload(globalBoardPayload),
        });
      },
    );

    expect(seenRequests[0]).toStrictEqual({
      source: 'lever',
      phase: 'feed',
      url: 'https://api.lever.co/v0/postings/acme-global?mode=json',
    });
    expect(page1.ok).toBe(true);
    if (!page1.ok) {
      return;
    }
    expect(page1.next).toStrictEqual({ kind: 'page', value: 2 });
    expect(page1.returnedCount).toBe(3);
    expect(page1.items).toHaveLength(3);

    const [first, second, third] = page1.items;

    expect(first?.ok).toBe(true);
    if (first?.ok) {
      const { observation } = first;
      expect(observation.identity).toStrictEqual({
        source: 'lever',
        externalId: 'acme-global:posting-1',
        recordId: deriveRecordId('lever', 'acme-global:posting-1'),
      });
      expect(observation.content.title).toBe(
        'Senior Backend Engineer (TypeScript)',
      );
      expect(observation.content.employerName).toBe('acme-global');
      expect(observation.content.sourceEmployerKey).toBe('acme-global');
      expect(observation.origin.listingUrl).toBe(
        'https://jobs.lever.co/acme-global/posting-1',
      );
      expect(observation.content.application).toStrictEqual({
        destination: {
          kind: 'employer_ats',
          url: 'https://jobs.lever.co/acme-global/posting-1',
        },
        applicationEmail: null,
        generalContactEmail: null,
      });
      expect(observation.content.employmentTypes).toStrictEqual(['Full-time']);
      expect(observation.content.seniority).toStrictEqual(['Senior']);
    }

    expect(second?.ok).toBe(true);
    if (second?.ok) {
      expect(second.observation.identity.externalId).toBe(
        'acme-global:posting-fail-open',
      );
      expect(second.observation.content.locationText).toBeNull();
      expect(second.observation.content.workLocation).toStrictEqual({
        kind: 'unknown',
      });
    }

    expect(third?.ok).toBe(true);
    if (third?.ok) {
      expect(third.observation.identity.externalId).toBe(
        'acme-global:posting-country-team',
      );
    }

    // Page 2 advances to the EU board on api.eu.lever.co and enforces remainingItems cap
    const euBoardPayload = [
      makeLeverPosting({
        id: 'eu-posting-1',
        text: 'Fullstack Engineer',
        categories: {
          department: 'Engineering',
          location: 'Munich, Germany',
          level: 'Senior',
        },
        country: 'DE',
        hostedUrl: 'https://jobs.eu.lever.co/acme-eu/eu-posting-1',
        applyUrl: 'https://jobs.eu.lever.co/acme-eu/eu-posting-1/apply',
      }),
      makeLeverPosting({
        id: 'eu-posting-2',
        text: 'Backend Engineer',
        categories: {
          department: 'Engineering',
          location: 'Berlin, Germany',
          level: 'Mid',
        },
        country: 'DE',
        hostedUrl: 'https://jobs.eu.lever.co/acme-eu/eu-posting-2',
        applyUrl: 'https://jobs.eu.lever.co/acme-eu/eu-posting-2/apply',
      }),
    ];

    const page2 = await readLeverPage(
      {
        ...baseInput,
        settings: filteredSettings,
        cursor: page1.next,
        remainingItems: 1,
      },
      (request) => {
        seenRequests.push(request);
        return Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: encodeLeverPayload(euBoardPayload),
        });
      },
    );

    expect(seenRequests[1]).toStrictEqual({
      source: 'lever',
      phase: 'feed',
      url: 'https://api.eu.lever.co/v0/postings/acme-eu?mode=json',
    });
    expect(page2.ok).toBe(true);
    if (!page2.ok) {
      return;
    }
    expect(page2.next).toBeNull();
    expect(page2.returnedCount).toBe(1);
    expect(page2.items).toHaveLength(1);
    if (page2.items[0]?.ok) {
      const { observation } = page2.items[0];
      expect(observation.identity).toStrictEqual({
        source: 'lever',
        externalId: 'acme-eu:eu-posting-1',
        recordId: deriveRecordId('lever', 'acme-eu:eu-posting-1'),
      });
      expect(observation.content.employerName).toBe('acme-eu');
      expect(observation.content.sourceEmployerKey).toBe('acme-eu');
      expect(observation.content.application.destination).toStrictEqual({
        kind: 'employer_ats',
        url: 'https://jobs.eu.lever.co/acme-eu/eu-posting-1',
      });
    }
  });

  it('composes composite descriptions, timestamps, location wording, and URL fallback', async () => {
    const singleBoardSettings: SettingsFor<'lever'> = {
      ...leverTestSettings,
      filters: {
        boards: ['acme-global'],
      },
    };

    const createdAtMs = 1_767_000_000_000;
    const oversizeText = 'A'.repeat(65 * 1024);

    const payload = [
      // 1. Composite plain + lists (HTML sanitized) + additionalPlain, valid epoch ms, location dedup & wording
      makeLeverPosting({
        id: 'composite-1',
        text: 'Staff TypeScript Engineer',
        categories: {
          commitment: 'Full-time',
          department: 'Engineering',
          location: 'Berlin, Germany',
          allLocations: ['Berlin, Germany', 'Remote - EU'],
          level: 'Senior',
        },
        country: 'DE',
        workplaceType: 'hybrid',
        createdAt: createdAtMs,
        descriptionPlain: 'Intro plain summary.',
        description: '<p>Intro HTML that should not override plain.</p>',
        lists: [
          {
            text: 'Responsibilities',
            content:
              '<li>Design &amp; build APIs</li><script>alert(1)</script>',
          },
          {
            text: 'Requirements',
            content: '<li>Strong TypeScript &amp; Node.js</li>',
          },
        ],
        additionalPlain: 'Closing plain benefits.',
        additional: '<p>Closing HTML that should not override plain.</p>',
        hostedUrl: 'https://jobs.lever.co/acme-global/composite-1',
        applyUrl: 'https://jobs.lever.co/acme-global/composite-1/apply',
      }),
      // 2. HTML fallback for description + additional, applyUrl fallback when hostedUrl is absent,
      //    "Unspecified" workplaceType omitted
      makeLeverPosting({
        id: 'fallback-2',
        text: 'Platform Engineer',
        categories: {
          location: null,
          allLocations: [],
        },
        country: null,
        workplaceType: 'Unspecified',
        createdAt: null,
        descriptionPlain: '   ',
        description:
          '<h2>Overview</h2><p>Operate &amp; scale cloud services.</p><script>evil()</script>',
        lists: [
          {
            text: 'Stack',
            content: '<li>TypeScript</li>',
          },
        ],
        additionalPlain: null,
        additional: '<p>Flexible working hours.</p>',
        hostedUrl: null,
        applyUrl: 'https://jobs.lever.co/acme-global/fallback-2/apply',
      }),
      // 3. Missing description across all parts + invalid createdAt timestamp diagnostic
      makeLeverPosting({
        id: 'missing-desc-3',
        text: 'Backend Engineer',
        categories: {
          location: 'Munich, Germany',
        },
        country: 'DE',
        workplaceType: 'unspecified',
        createdAt: 'not-an-epoch',
        descriptionPlain: null,
        description: '   ',
        lists: [],
        additionalPlain: null,
        additional: null,
        hostedUrl: 'https://jobs.lever.co/acme-global/missing-desc-3',
      }),
      // 4. Oversize composite description (> 64 KiB) rejected per item
      makeLeverPosting({
        id: 'oversize-4',
        text: 'Oversize Description Engineer',
        descriptionPlain: oversizeText,
        lists: [],
        additionalPlain: null,
        hostedUrl: 'https://jobs.lever.co/acme-global/oversize-4',
      }),
      // 5. Missing valid HTTPS URLs rejected with unsafe_listing_url
      makeLeverPosting({
        id: 'unsafe-url-5',
        text: 'Unsafe URL Engineer',
        hostedUrl: 'http://insecure.example/acme-global/unsafe-url-5',
        applyUrl: 'javascript:alert(1)',
      }),
    ];

    const page = await readLeverPage(
      { ...baseInput, settings: singleBoardSettings, cursor: null },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: encodeLeverPayload(payload),
        }),
    );

    expect(page.ok).toBe(true);
    if (!page.ok) {
      return;
    }
    expect(page.items).toHaveLength(5);

    const [composite, fallback, missingDesc, oversize, unsafeUrl] = page.items;

    expect(composite?.ok).toBe(true);
    if (composite?.ok) {
      const { observation } = composite;
      expect(observation.content.description.coverage).toBe('full_as_supplied');
      const descText = observation.content.description.text ?? '';
      expect(descText).toContain('Intro plain summary.');
      expect(descText).toContain('Responsibilities');
      expect(descText).toContain('Design & build APIs');
      expect(descText).toContain('Requirements');
      expect(descText).toContain('Strong TypeScript & Node.js');
      expect(descText).toContain('Closing plain benefits.');
      expect(descText).not.toContain('<script>');
      expect(descText).not.toContain('alert(1)');
      expect(descText).not.toContain('should not override plain');
      expect(descText.indexOf('Intro plain summary.')).toBeLessThan(
        descText.indexOf('Responsibilities'),
      );
      expect(descText.indexOf('Responsibilities')).toBeLessThan(
        descText.indexOf('Closing plain benefits.'),
      );

      expect(observation.publishedAt).toBe(new Date(createdAtMs).toISOString());
      expect(observation.content.locationText).toBe(
        'Berlin, Germany; Remote - EU; DE; hybrid',
      );
      expect(observation.content.workLocation).toStrictEqual({
        kind: 'wording',
        text: 'Berlin, Germany; Remote - EU; DE; hybrid',
      });

      expect(observation.content.employerCountry).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.postingLanguage).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.requiredLanguages).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.timezones).toStrictEqual({ kind: 'unknown' });
      expect(observation.content.contractualEligibility).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.application).toStrictEqual({
        destination: {
          kind: 'employer_ats',
          url: 'https://jobs.lever.co/acme-global/composite-1',
        },
        applicationEmail: null,
        generalContactEmail: null,
      });
      expect(observation.diagnostics).toStrictEqual([]);
    }

    expect(fallback?.ok).toBe(true);
    if (fallback?.ok) {
      const { observation } = fallback;
      const descText = observation.content.description.text ?? '';
      expect(observation.content.description.coverage).toBe('full_as_supplied');
      expect(descText).toContain('Operate & scale cloud services.');
      expect(descText).toContain('Stack');
      expect(descText).toContain('TypeScript');
      expect(descText).toContain('Flexible working hours.');
      expect(descText).not.toContain('<script>');
      expect(descText).not.toContain('evil()');
      expect(descText).not.toContain('<p>');

      expect(observation.origin.listingUrl).toBe(
        'https://jobs.lever.co/acme-global/fallback-2/apply',
      );
      expect(observation.content.application.destination).toStrictEqual({
        kind: 'employer_ats',
        url: 'https://jobs.lever.co/acme-global/fallback-2/apply',
      });
      expect(observation.content.locationText).toBeNull();
      expect(observation.content.workLocation).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.publishedAt).toBeNull();
      expect(observation.diagnostics).toStrictEqual([]);
    }

    expect(missingDesc?.ok).toBe(true);
    if (missingDesc?.ok) {
      const { observation } = missingDesc;
      expect(observation.content.description.coverage).toBe('missing');
      expect(observation.publishedAt).toBeNull();
      expect(observation.diagnostics).toContain('description_missing');
      expect(observation.diagnostics).toContain('invalid_publication_date');
      expect(observation.content.locationText).toBe('Munich, Germany; DE');
      expect(observation.content.locationText?.toLowerCase()).not.toContain(
        'unspecified',
      );
    }

    expect(oversize).toStrictEqual({
      ok: false,
      diagnostic: 'oversize_item',
    });

    expect(unsafeUrl).toStrictEqual({
      ok: false,
      diagnostic: 'unsafe_listing_url',
    });
  });

  it('isolates board-level failures, empty boards, and malformed postings', async () => {
    // 1. Valid empty board [] (HTTP 200) advances cleanly without skippedBoardError
    const emptyBoard = await readLeverPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeLeverPayload([]),
      }),
    );
    expect(emptyBoard).toStrictEqual({
      ok: true,
      returnedCount: 0,
      items: [],
      next: { kind: 'page', value: 2 },
    });

    // 2. Board-level transport/HTTP/media/size errors skip only that board
    const isolatedCases: readonly {
      readonly code: SourceErrorCode;
      readonly httpStatus: number | null;
    }[] = [
      { code: 'http_error', httpStatus: 404 },
      { code: 'provider_unavailable', httpStatus: 503 },
      { code: 'timeout', httpStatus: null },
      { code: 'body_limit', httpStatus: null },
      { code: 'invalid_media_type', httpStatus: null },
      { code: 'transport', httpStatus: null },
    ];
    for (const testCase of isolatedCases) {
      const skipped = await readLeverPage(baseInput, () =>
        Promise.resolve({
          ok: false,
          error: { kind: testCase.code },
          httpStatus: testCase.httpStatus,
        }),
      );
      expect(skipped, `isolated board error ${testCase.code}`).toStrictEqual({
        ok: true,
        returnedCount: 0,
        items: [],
        next: { kind: 'page', value: 2 },
        skippedBoardError: testCase.code,
      });
    }

    // 3. Non-array JSON envelopes and malformed JSON syntax are isolated as invalid_envelope
    const malformedEnvelopes = [
      { label: 'invalid JSON syntax', body: new TextEncoder().encode('{bad') },
      {
        label: 'JSON object instead of array',
        body: encodeLeverPayload({ error: 'Not found' }),
      },
      { label: 'null JSON payload', body: encodeLeverPayload(null) },
      { label: 'string JSON payload', body: encodeLeverPayload('unexpected') },
    ];
    for (const testCase of malformedEnvelopes) {
      const skipped = await readLeverPage(baseInput, () =>
        Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: testCase.body,
        }),
      );
      expect(skipped, testCase.label).toStrictEqual({
        ok: true,
        returnedCount: 0,
        items: [],
        next: { kind: 'page', value: 2 },
        skippedBoardError: 'invalid_envelope',
      });
    }

    // 4. Fatal/control errors abort instead of skipping
    const fatalErrorCodes: readonly SourceErrorCode[] = [
      'rate_limit',
      'access_denied',
      'cancelled',
      'time_cap',
    ];
    for (const fatalCode of fatalErrorCodes) {
      const aborted = await readLeverPage(baseInput, () =>
        Promise.resolve({
          ok: false,
          error: { kind: fatalCode },
          httpStatus: null,
        }),
      );
      expect(aborted, `fatal error ${fatalCode}`).toStrictEqual({
        ok: false,
        returnedCount: null,
        error: { kind: fatalCode },
      });
    }

    // 5. Malformed individual postings inside a valid array produce per-item diagnostics
    //    without losing valid sibling postings
    const mixedBoard = await readLeverPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeLeverPayload([
          makeLeverPosting({ id: 'valid-1' }),
          makeLeverPosting({ id: '   ', text: 'Blank ID Posting' }),
          makeLeverPosting({ id: 'blank-title', text: '   ' }),
          makeLeverPosting({
            id: 'unsafe-url',
            hostedUrl: 'http://insecure.example/posting',
            applyUrl: null,
          }),
          null,
        ]),
      }),
    );

    expect(mixedBoard.ok).toBe(true);
    if (!mixedBoard.ok) {
      return;
    }
    expect(mixedBoard.returnedCount).toBe(5);
    expect(mixedBoard.items).toHaveLength(5);
    const [validItem, blankIdItem, blankTitleItem, unsafeUrlItem, nullItem] =
      mixedBoard.items;
    expect(validItem?.ok).toBe(true);
    if (validItem?.ok) {
      expect(validItem.observation.identity.externalId).toBe(
        'acme-global:valid-1',
      );
    }
    expect(blankIdItem).toStrictEqual({
      ok: false,
      diagnostic: 'invalid_identity',
    });
    expect(blankTitleItem).toStrictEqual({
      ok: false,
      diagnostic: 'invalid_required_text',
    });
    expect(unsafeUrlItem).toStrictEqual({
      ok: false,
      diagnostic: 'unsafe_listing_url',
    });
    expect(nullItem).toStrictEqual({
      ok: false,
      diagnostic: 'invalid_identity',
    });

    // 6. End-to-end feed run: skips 404 board and commits surviving global + EU boards
    const partialHarness = createLeverFeedHarness({
      boards: ['acme-global', 'migrated-board'],
      euBoards: ['acme-eu'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/migrated-board?mode=json')) {
          return http404Attempt(headersAt);
        }
        if (url.includes('/acme-global?mode=json')) {
          return jsonAttempt([makeLeverPosting({ id: 'global-1' })], headersAt);
        }
        return jsonAttempt(
          [
            makeLeverPosting({
              id: 'eu-1',
              hostedUrl: 'https://jobs.eu.lever.co/acme-eu/eu-1',
            }),
          ],
          headersAt,
        );
      },
    });

    const partialResult = await runFixtureFeed({
      deps: partialHarness.deps,
      lease,
      runId: RUN_ID,
      settings: partialHarness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(partialResult.conclusion.source).toBe('lever');
    expect(partialResult.conclusion.collection.outcome).toBe('success');
    expect(
      partialHarness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acme-global:global-1', 'acme-eu:eu-1']);

    // 7. End-to-end feed run: fails source when every configured board is skipped
    const allFailedHarness = createLeverFeedHarness({
      boards: ['migrated-board'],
      euBoards: ['corrupt-eu-board'],
      respond: (url, _attemptIndex, headersAt) =>
        url.includes('/migrated-board?mode=json')
          ? http404Attempt(headersAt)
          : rawAttempt('{"error":"not-an-array"}', headersAt),
    });

    const allFailedResult = await runFixtureFeed({
      deps: allFailedHarness.deps,
      lease,
      runId: RUN_ID,
      settings: allFailedHarness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(allFailedHarness.committed).toHaveLength(0);
    expect(allFailedResult.conclusion.source).toBe('lever');
    expect(allFailedResult.conclusion.collection.outcome).toBe('failed');
    expect(allFailedResult.conclusion.stopCodes).not.toContain('exhausted');
  });
});
