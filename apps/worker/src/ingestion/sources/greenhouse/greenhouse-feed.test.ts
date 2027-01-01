import { deriveRecordId, type VacancyObservation } from '@job-scout/core';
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
import {
  encodeGreenhouseEnvelope,
  greenhouseTestSettings,
  makeGreenhouseDepartmentsEnvelope,
  makeGreenhouseJob,
} from '../../test-fixtures/greenhouse-feed/settings.ts';
import { trackedCommand } from '../../test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from '../../test-fixtures/jobicy-run/fixture-runtime.ts';
import {
  greenhouseFeedAdapter,
  greenhouseFeedRequest,
  readGreenhousePage,
} from './greenhouse.ts';
import { getSourceStrategy } from '../registry.ts';

const OBSERVED_AT = '2026-12-30T10:00:00.000Z';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const POLICY_REVISION = 'greenhouse-test-v1';

const lease: Lease = {
  datasetId: '4173e788-c529-4027-84c6-b3957b8651fb',
  generation: 0,
  token: '630735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2026-12-30T10:30:00.000Z',
};

const baseInput: FeedPageInput<'greenhouse'> = {
  settings: greenhouseTestSettings,
  cursor: null,
  remainingItems: 100,
  observedAt: OBSERVED_AT,
  runId: RUN_ID,
  policyRevision: POLICY_REVISION,
};

function jsonAttempt(payload: unknown, headersAt: string): AttemptResult {
  const body = encodeGreenhouseEnvelope(payload);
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

function http503Attempt(headersAt: string): AttemptResult {
  return {
    kind: 'failed',
    reason: 'transport',
    bytesRead: 0,
    response: { status: 503, headersAt, retryAfter: null },
  };
}

function makeLightweightIndexJob(overrides: Record<string, unknown> = {}) {
  const { content: _omitted, ...rest } = makeGreenhouseJob(overrides);
  return rest;
}

function createFeedHarness(options: {
  boards: readonly string[];
  maxRecords?: number;
  maxDetailFetches?: number;
  departmentIncludeKeywords?: readonly string[];
  departmentExcludeKeywords?: readonly string[];
  locationIncludeKeywords?: readonly string[];
  titleIncludeKeywords?: readonly string[];
  titleExcludeKeywords?: readonly string[];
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
  let reservedAttempts = 0;

  const settingsInput: SettingsFor<'greenhouse'> = {
    ...greenhouseTestSettings,
    filters: {
      boards: [...options.boards],
      ...(options.departmentIncludeKeywords === undefined
        ? {}
        : {
            departmentIncludeKeywords: [...options.departmentIncludeKeywords],
          }),
      ...(options.departmentExcludeKeywords === undefined
        ? {}
        : {
            departmentExcludeKeywords: [...options.departmentExcludeKeywords],
          }),
      ...(options.locationIncludeKeywords === undefined
        ? {}
        : {
            locationIncludeKeywords: [...options.locationIncludeKeywords],
          }),
      ...(options.titleIncludeKeywords === undefined
        ? {}
        : {
            titleIncludeKeywords: [...options.titleIncludeKeywords],
          }),
      ...(options.titleExcludeKeywords === undefined
        ? {}
        : {
            titleExcludeKeywords: [...options.titleExcludeKeywords],
          }),
    },
    budgets: {
      ...greenhouseTestSettings.budgets,
      ...(options.maxRecords === undefined
        ? {}
        : { maxRecords: options.maxRecords }),
      ...(options.maxDetailFetches === undefined
        ? {}
        : { maxDetailFetches: options.maxDetailFetches }),
    },
  };

  const resolved = withRunFixture(runFixtureEnvironment, (runtime) =>
    resolveSourceSettings({
      runtime,
      source: 'greenhouse',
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
    }) => {
      reservedAttempts += 1;
      return Promise.resolve({
        ok: true,
        maxBodyBytes,
        attemptId: { runId, source, phase, requestOrdinal, attemptNumber },
      });
    },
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
    getReservedAttempts: () => reservedAttempts,
  };
}

describe('greenhouse feed adapter', () => {
  it('decodes HTML-escaped descriptions and quarantines malformed job items', async () => {
    expect(greenhouseFeedAdapter.key).toBe('greenhouse');
    expect(greenhouseFeedRequest(greenhouseTestSettings, 1)).toStrictEqual({
      source: 'greenhouse',
      phase: 'feed',
      url: 'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
    });

    const result = await readGreenhousePage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeGreenhouseEnvelope(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 1,
              name: 'Engineering',
              jobs: [
                makeGreenhouseJob({
                  id: 10042,
                  content:
                    '&lt;h2&gt;About the Role&lt;/h2&gt;&lt;p&gt;Build &amp;amp; scale TypeScript APIs.&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;',
                }),
                makeGreenhouseJob({
                  id: 'not-an-integer',
                  title: 'Invalid ID Role',
                }),
                makeGreenhouseJob({
                  id: 10044,
                  title: '   ',
                }),
                makeGreenhouseJob({
                  id: 10045,
                  absolute_url: 'http://insecure.example/jobs/10045',
                }),
              ],
            },
          ]),
        ),
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.returnedCount).toBe(4);
    expect(result.next).toStrictEqual({ kind: 'page', value: 2 });

    const [valid, badId, blankTitle, insecureUrl] = result.items;
    expect(valid?.ok).toBe(true);
    if (valid?.ok) {
      expect(valid.observation.identity.externalId).toBe('acmecloud:10042');
      expect(valid.observation.content.description.coverage).toBe(
        'full_as_supplied',
      );
      expect(valid.observation.content.description.text).toContain(
        'About the Role',
      );
      expect(valid.observation.content.description.text).toContain(
        'Build & scale TypeScript APIs.',
      );
      expect(valid.observation.content.description.text).not.toContain('<p>');
      expect(valid.observation.content.description.text).not.toContain('&lt;');
      expect(valid.observation.content.description.text).not.toContain(
        'alert(1)',
      );
    }

    expect(badId).toStrictEqual({ ok: false, diagnostic: 'invalid_identity' });
    expect(blankTitle).toStrictEqual({
      ok: false,
      diagnostic: 'invalid_required_text',
    });
    expect(insecureUrl?.ok).toBe(false);
  });

  it('normalizes Greenhouse job fields without fabricating eligibility or contacts', async () => {
    const result = await readGreenhousePage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeGreenhouseEnvelope(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 1,
              name: 'Engineering',
              jobs: [
                makeGreenhouseJob({
                  id: 10042,
                  company_name: 'Acme Cloud GmbH',
                  location: { name: 'Berlin, Germany (Hybrid)' },
                  absolute_url:
                    'https://boards.greenhouse.io/acmecloud/jobs/10042',
                  language: 'en',
                  first_published: '2026-12-20T09:00:00-05:00',
                  updated_at: '2026-12-28T14:30:00-05:00',
                }),
                makeGreenhouseJob({
                  id: 10043,
                  company_name: '   ',
                  location: null,
                  absolute_url:
                    'https://boards.greenhouse.io/acmecloud/jobs/10043',
                  language: null,
                  first_published: null,
                  updated_at: null,
                }),
              ],
            },
          ]),
        ),
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    const [fullItem, minimalItem] = result.items;
    expect(fullItem?.ok).toBe(true);
    if (fullItem?.ok) {
      const { observation } = fullItem;
      expect(observation.identity).toStrictEqual({
        source: 'greenhouse',
        externalId: 'acmecloud:10042',
        recordId: deriveRecordId('greenhouse', 'acmecloud:10042'),
      });
      expect(observation.content.employerName).toBe('Acme Cloud GmbH');
      expect(observation.content.sourceEmployerKey).toBe('acmecloud');
      expect(observation.content.locationText).toBe('Berlin, Germany (Hybrid)');
      expect(observation.content.workLocation).toStrictEqual({
        kind: 'wording',
        text: 'Berlin, Germany (Hybrid)',
      });
      expect(observation.content.postingLanguage).toStrictEqual({
        kind: 'stated',
        code: 'en',
        field: 'language',
      });
      expect(observation.content.requiredLanguages).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.contractualEligibility).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.employerCountry).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.timezones).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.application).toStrictEqual({
        destination: {
          kind: 'employer_ats',
          url: 'https://boards.greenhouse.io/acmecloud/jobs/10042',
        },
        applicationEmail: null,
        generalContactEmail: null,
      });
      expect(observation.publishedAt).toBe('2026-12-20T14:00:00.000Z');
      expect(observation.sourceUpdatedAt).toBe('2026-12-28T19:30:00.000Z');
      expect(observation.expiresAt).toBeNull();
    }

    expect(minimalItem?.ok).toBe(true);
    if (minimalItem?.ok) {
      const { observation } = minimalItem;
      expect(observation.identity.externalId).toBe('acmecloud:10043');
      expect(observation.content.employerName).toBe('acmecloud');
      expect(observation.content.locationText).toBeNull();
      expect(observation.content.workLocation).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.postingLanguage).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.requiredLanguages).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.contractualEligibility).toStrictEqual({
        kind: 'unknown',
      });
      expect(observation.content.application.applicationEmail).toBeNull();
      expect(observation.content.application.generalContactEmail).toBeNull();
    }
  });

  it('applies optional conservative department filter while keeping empty departments', async () => {
    const filteredSettings: SettingsFor<'greenhouse'> = {
      ...greenhouseTestSettings,
      filters: {
        boards: ['acmecloud'],
        departmentIncludeKeywords: ['engineering', 'platform'],
      },
    };
    const jobsPayload = makeGreenhouseDepartmentsEnvelope([
      {
        id: 10,
        name: 'Core Engineering',
        jobs: [
          makeGreenhouseJob({
            id: 1,
            title: 'Backend Engineer',
          }),
        ],
      },
      {
        id: 11,
        name: 'Enterprise Sales',
        jobs: [
          makeGreenhouseJob({
            id: 2,
            title: 'Enterprise Account Executive',
          }),
        ],
      },
      {
        id: null,
        name: 'No Department',
        jobs: [
          makeGreenhouseJob({
            id: 3,
            title: 'Generalist Software Developer',
          }),
        ],
      },
      {
        id: 99,
        name: '   ',
        jobs: [
          makeGreenhouseJob({
            id: 4,
            title: 'Staff Systems Engineer',
          }),
        ],
      },
      {
        id: 12,
        name: 'Legal',
        jobs: [
          makeGreenhouseJob({
            id: 5,
            title: 'Platform Infrastructure Engineer',
          }),
        ],
      },
      {
        id: 13,
        name: 'Cloud Platform',
        jobs: [
          makeGreenhouseJob({
            id: 5,
            title: 'Platform Infrastructure Engineer',
          }),
        ],
      },
    ]);

    const filtered = await readGreenhousePage(
      { ...baseInput, settings: filteredSettings },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: encodeGreenhouseEnvelope(jobsPayload),
        }),
    );

    expect(filtered.ok).toBe(true);
    if (!filtered.ok) {
      return;
    }
    const keptIds = filtered.items.map((item) => {
      expect(item.ok).toBe(true);
      return item.ok ? item.observation.identity.externalId : null;
    });
    expect(keptIds).toStrictEqual([
      'acmecloud:1',
      'acmecloud:3',
      'acmecloud:4',
      'acmecloud:5',
    ]);

    const unfiltered = await readGreenhousePage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeGreenhouseEnvelope(jobsPayload),
      }),
    );
    expect(unfiltered.ok).toBe(true);
    if (unfiltered.ok) {
      expect(unfiltered.items).toHaveLength(5);
    }
  });

  it('isolates single-board 404/5xx failures and fails source when zero boards succeed', async () => {
    const isolated = createFeedHarness({
      boards: [
        'acmecloud',
        'migrated-board',
        'flaky-board',
        'example-platform',
      ],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/boards/acmecloud/')) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              {
                id: 1,
                name: 'Engineering',
                jobs: [makeGreenhouseJob({ id: 2001 })],
              },
            ]),
            headersAt,
          );
        }
        if (url.includes('/boards/migrated-board/')) {
          return http404Attempt(headersAt);
        }
        if (url.includes('/boards/flaky-board/')) {
          return http503Attempt(headersAt);
        }
        return jsonAttempt(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 2,
              name: 'Engineering',
              jobs: [
                makeGreenhouseJob({
                  id: 3001,
                  company_name: 'Example Platform Inc',
                  absolute_url:
                    'https://boards.greenhouse.io/example-platform/jobs/3001',
                }),
              ],
            },
          ]),
          headersAt,
        );
      },
    });

    const isolatedResult = await runFixtureFeed({
      deps: isolated.deps,
      lease,
      runId: RUN_ID,
      settings: isolated.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(isolatedResult.conclusion.source).toBe('greenhouse');
    expect(isolatedResult.conclusion.collection.outcome).toBe('success');
    expect(
      isolated.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:2001', 'example-platform:3001']);
    const visitedUrls = isolated.requests.map((entry) => entry.url);
    expect(visitedUrls[0]).toBe(
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
    );
    expect(visitedUrls).toContain(
      'https://boards-api.greenhouse.io/v1/boards/migrated-board/departments',
    );
    expect(visitedUrls).toContain(
      'https://boards-api.greenhouse.io/v1/boards/flaky-board/departments',
    );
    expect(visitedUrls.at(-1)).toBe(
      'https://boards-api.greenhouse.io/v1/boards/example-platform/departments',
    );
    for (let index = 1; index < isolated.requests.length; index += 1) {
      const previous = isolated.requests[index - 1];
      const current = isolated.requests[index];
      if (previous !== undefined && current !== undefined) {
        expect(current.elapsedMs - previous.elapsedMs).toBeGreaterThanOrEqual(
          1_000,
        );
      }
    }

    const capped = createFeedHarness({
      boards: ['acmecloud', 'example-platform'],
      maxRecords: 2,
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/boards/acmecloud/')) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              {
                id: 1,
                name: 'Engineering',
                jobs: [
                  makeGreenhouseJob({ id: 2011 }),
                  makeGreenhouseJob({ id: 2012 }),
                ],
              },
            ]),
            headersAt,
          );
        }
        return jsonAttempt(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 2,
              name: 'Engineering',
              jobs: [
                makeGreenhouseJob({
                  id: 3011,
                  absolute_url:
                    'https://boards.greenhouse.io/example-platform/jobs/3011',
                }),
                makeGreenhouseJob({
                  id: 3012,
                  absolute_url:
                    'https://boards.greenhouse.io/example-platform/jobs/3012',
                }),
              ],
            },
          ]),
          headersAt,
        );
      },
    });

    await runFixtureFeed({
      deps: capped.deps,
      lease,
      runId: RUN_ID,
      settings: capped.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });
    expect(capped.committed).toHaveLength(2);
    expect(
      capped.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:2011', 'acmecloud:2012']);

    const allFailed = createFeedHarness({
      boards: ['migrated-board', 'flaky-board'],
      respond: (url, _attemptIndex, headersAt) =>
        url.includes('/boards/migrated-board/')
          ? http404Attempt(headersAt)
          : http503Attempt(headersAt),
    });

    const allFailedResult = await runFixtureFeed({
      deps: allFailed.deps,
      lease,
      runId: RUN_ID,
      settings: allFailed.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(allFailed.committed).toHaveLength(0);
    expect(allFailedResult.conclusion.source).toBe('greenhouse');
    expect(allFailedResult.conclusion.collection.outcome).toBe('failed');
    expect(allFailedResult.conclusion.collection.errorClass).not.toBeNull();
    expect(allFailedResult.conclusion.stopCodes).not.toContain('exhausted');
  });

  it('treats empty valid board as healthy and advances to next board', async () => {
    const emptyThenHealthy = createFeedHarness({
      boards: ['empty-board', 'acmecloud'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/boards/empty-board/')) {
          return jsonAttempt({ departments: [] }, headersAt);
        }
        return jsonAttempt(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 1,
              name: 'Engineering',
              jobs: [makeGreenhouseJob({ id: 4001 })],
            },
          ]),
          headersAt,
        );
      },
    });

    const firstResult = await runFixtureFeed({
      deps: emptyThenHealthy.deps,
      lease,
      runId: RUN_ID,
      settings: emptyThenHealthy.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(firstResult.conclusion.collection.outcome).toBe('success');
    expect(firstResult.conclusion.stopCodes).toStrictEqual(['exhausted']);
    expect(emptyThenHealthy.requests.map((entry) => entry.url)).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/empty-board/departments',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
    ]);
    expect(
      emptyThenHealthy.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:4001']);

    const emptyThenBroken = createFeedHarness({
      boards: ['empty-board', 'migrated-board'],
      respond: (url, _attemptIndex, headersAt) =>
        url.includes('/boards/empty-board/')
          ? jsonAttempt({ departments: [] }, headersAt)
          : http404Attempt(headersAt),
    });

    const secondResult = await runFixtureFeed({
      deps: emptyThenBroken.deps,
      lease,
      runId: RUN_ID,
      settings: emptyThenBroken.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(secondResult.conclusion.collection.outcome).toBe('success');
    expect(emptyThenBroken.requests.map((entry) => entry.url)).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/empty-board/departments',
      'https://boards-api.greenhouse.io/v1/boards/migrated-board/departments',
    ]);
  });

  it('filters lightweight Greenhouse board entries by department, location, and title before detail fetch', async () => {
    const indexEnvelope = makeGreenhouseDepartmentsEnvelope([
      {
        id: 1,
        name: 'Core Engineering',
        jobs: [
          makeLightweightIndexJob({
            id: 5001,
            title: 'Performance Engineer',
            location: { name: 'Barcelona; Berlin, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5001',
          }),
          makeLightweightIndexJob({
            id: 5004,
            title: 'Full-Stack Engineer',
            location: { name: 'Berlin, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5004',
          }),
          makeLightweightIndexJob({
            id: 5006,
            title: 'Senior Backend Engineer',
            location: { name: 'San Francisco, CA, United States' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5006',
          }),
          makeLightweightIndexJob({
            id: 5007,
            title: 'Principal Software Engineer',
            location: { name: 'Berlin, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5007',
          }),
          makeLightweightIndexJob({
            id: 5008,
            title: 'Lead RF Test & Integration Engineer',
            location: { name: 'Munich, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5008',
          }),
          makeLightweightIndexJob({
            id: 5009,
            title: 'VP of Engineering',
            location: { name: 'Remote' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5009',
          }),
        ],
      },
      {
        id: 3,
        name: 'Sales Enablement',
        jobs: [
          makeLightweightIndexJob({
            id: 5004,
            title: 'Full-Stack Engineer',
            location: { name: 'Berlin, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5004',
          }),
        ],
      },
      {
        id: 4,
        name: 'Enterprise Sales',
        jobs: [
          makeLightweightIndexJob({
            id: 5005,
            title: 'Account Executive',
            location: { name: 'Berlin, Germany' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5005',
          }),
        ],
      },
      {
        id: null,
        name: 'No Department',
        jobs: [
          makeLightweightIndexJob({
            id: 5002,
            title: 'MVP Platform Engineer',
            location: { name: 'Remote - EU' },
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5002',
          }),
          makeLightweightIndexJob({
            id: 5003,
            title: 'Backend Engineer',
            location: null,
            absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5003',
          }),
        ],
      },
    ]);

    const detailById = new Map<number, Record<string, unknown>>([
      [
        5001,
        makeGreenhouseJob({
          id: 5001,
          title: 'Performance Engineer',
          departments: [{ id: 1, name: 'Core Engineering' }],
          location: { name: 'Barcelona; Berlin, Germany' },
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5001',
          content:
            '&lt;p&gt;Optimize distributed TypeScript services.&lt;/p&gt;',
        }),
      ],
      [
        5002,
        makeGreenhouseJob({
          id: 5002,
          title: 'MVP Platform Engineer',
          departments: [],
          location: { name: 'Remote - EU' },
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5002',
          content: '&lt;p&gt;Build core platform tooling.&lt;/p&gt;',
        }),
      ],
      [
        5003,
        makeGreenhouseJob({
          id: 5003,
          title: 'Backend Engineer',
          departments: undefined,
          location: null,
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/5003',
          content: '&lt;p&gt;Design resilient APIs.&lt;/p&gt;',
        }),
      ],
    ]);

    const harness = createFeedHarness({
      boards: ['acmecloud'],
      departmentIncludeKeywords: ['engineering', 'platform'],
      departmentExcludeKeywords: ['sales', 'recruiting'],
      locationIncludeKeywords: ['germany', 'remote'],
      titleExcludeKeywords: ['principal', 'rf', 'vp'],
      respond: (url, _attemptIndex, headersAt) => {
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments'
        ) {
          return jsonAttempt(indexEnvelope, headersAt);
        }
        const match = /\/jobs\/(\d+)$/u.exec(url);
        const id = match?.[1] === undefined ? NaN : Number(match[1]);
        const detail = detailById.get(id);
        if (detail !== undefined) {
          return jsonAttempt(detail, headersAt);
        }
        return http404Attempt(headersAt);
      },
    });

    const result = await runFixtureFeed({
      deps: harness.deps,
      lease,
      runId: RUN_ID,
      settings: harness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(result.conclusion.collection.outcome).toBe('success');
    expect(harness.requests.map((entry) => entry.url)).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/5001',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/5002',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/5003',
    ]);
    expect(
      harness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:5001', 'acmecloud:5002', 'acmecloud:5003']);
    expect(harness.getReservedAttempts()).toBe(1);
  });

  it('fetches Greenhouse job details only for filtered candidates and isolates single-job failures', async () => {
    const indexJobs = [
      makeLightweightIndexJob({
        id: 6001,
        title: 'Senior Backend Engineer',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6001',
      }),
      makeLightweightIndexJob({
        id: 6002,
        title: 'Principal Architect',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6002',
      }),
      makeLightweightIndexJob({
        id: 6003,
        title: 'Staff Backend Engineer',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6003',
      }),
      makeLightweightIndexJob({
        id: 6004,
        title: 'Cloud Infrastructure Engineer',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6004',
      }),
      makeLightweightIndexJob({
        id: 6005,
        title: 'Platform API Engineer',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6005',
      }),
      makeLightweightIndexJob({
        id: 6006,
        title: 'TypeScript Systems Engineer',
        absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6006',
      }),
    ];

    const harness = createFeedHarness({
      boards: ['acmecloud'],
      titleExcludeKeywords: ['principal'],
      respond: (url, _attemptIndex, headersAt) => {
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments'
        ) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              { id: 1, name: 'Engineering', jobs: indexJobs },
            ]),
            headersAt,
          );
        }
        if (url.endsWith('/jobs/6001')) {
          return jsonAttempt(
            makeGreenhouseJob({
              id: 6001,
              title: 'Senior Backend Engineer',
              absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6001',
              content:
                '&lt;h2&gt;Role&lt;/h2&gt;&lt;p&gt;Build &amp;amp; scale APIs.&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;',
            }),
            headersAt,
          );
        }
        if (url.endsWith('/jobs/6003')) {
          return http404Attempt(headersAt);
        }
        if (url.endsWith('/jobs/6004')) {
          return http503Attempt(headersAt);
        }
        if (url.endsWith('/jobs/6005')) {
          const invalidBody = new TextEncoder().encode('{invalid-json');
          return {
            kind: 'json_body',
            body: invalidBody,
            bytesRead: invalidBody.byteLength,
            response: { status: 200, headersAt, retryAfter: null },
          };
        }
        if (url.endsWith('/jobs/6006')) {
          return jsonAttempt(
            makeGreenhouseJob({
              id: 6006,
              title: 'TypeScript Systems Engineer',
              absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/6006',
              content: '&lt;p&gt;Own TypeScript services.&lt;/p&gt;',
            }),
            headersAt,
          );
        }
        return http404Attempt(headersAt);
      },
    });

    const result = await runFixtureFeed({
      deps: harness.deps,
      lease,
      runId: RUN_ID,
      settings: harness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(result.conclusion.collection.outcome).toBe('success');
    const visitedUrls = harness.requests.map((entry) => entry.url);
    expect(visitedUrls).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6001',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6003',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6004',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6005',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6006',
    ]);
    expect(visitedUrls).not.toContain(
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/6002',
    );
    expect(
      harness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:6001', 'acmecloud:6006']);

    const first = harness.committed[0];
    expect(first?.content.description.coverage).toBe('full_as_supplied');
    expect(first?.content.description.text).toContain('Role');
    expect(first?.content.description.text).toContain('Build & scale APIs.');
    expect(first?.content.description.text).not.toContain('<p>');
    expect(first?.content.description.text).not.toContain('&lt;');
    expect(first?.content.description.text).not.toContain('alert(1)');

    const second = harness.committed[1];
    expect(second?.content.description.text).toContain(
      'Own TypeScript services.',
    );
  });

  it('respects maxDetailFetches budget cap cleanly across boards', async () => {
    const harness = createFeedHarness({
      boards: ['acmecloud', 'example-platform'],
      maxDetailFetches: 2,
      respond: (url, _attemptIndex, headersAt) => {
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments'
        ) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              {
                id: 1,
                name: 'Engineering',
                jobs: [
                  makeGreenhouseJob({
                    id: 7001,
                    title: 'Inline Content Engineer',
                    absolute_url:
                      'https://boards.greenhouse.io/acmecloud/jobs/7001',
                    content:
                      '&lt;p&gt;Inline description already present.&lt;/p&gt;',
                  }),
                  makeLightweightIndexJob({
                    id: 7002,
                    title: 'Backend Engineer',
                    absolute_url:
                      'https://boards.greenhouse.io/acmecloud/jobs/7002',
                  }),
                ],
              },
            ]),
            headersAt,
          );
        }
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/7002'
        ) {
          return jsonAttempt(
            makeGreenhouseJob({
              id: 7002,
              title: 'Backend Engineer',
              absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/7002',
              content: '&lt;p&gt;Fetched detail for 7002.&lt;/p&gt;',
            }),
            headersAt,
          );
        }
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/example-platform/departments'
        ) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              {
                id: 2,
                name: 'Engineering',
                jobs: [
                  makeLightweightIndexJob({
                    id: 7003,
                    title: 'Platform Engineer',
                    company_name: 'Example Platform Inc',
                    absolute_url:
                      'https://boards.greenhouse.io/example-platform/jobs/7003',
                  }),
                  makeLightweightIndexJob({
                    id: 7004,
                    title: 'Overflow Detail Engineer',
                    company_name: 'Example Platform Inc',
                    absolute_url:
                      'https://boards.greenhouse.io/example-platform/jobs/7004',
                  }),
                ],
              },
            ]),
            headersAt,
          );
        }
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/example-platform/jobs/7003'
        ) {
          return jsonAttempt(
            makeGreenhouseJob({
              id: 7003,
              title: 'Platform Engineer',
              company_name: 'Example Platform Inc',
              absolute_url:
                'https://boards.greenhouse.io/example-platform/jobs/7003',
              content: '&lt;p&gt;Fetched detail for 7003.&lt;/p&gt;',
            }),
            headersAt,
          );
        }
        return http404Attempt(headersAt);
      },
    });

    const result = await runFixtureFeed({
      deps: harness.deps,
      lease,
      runId: RUN_ID,
      settings: harness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(result.conclusion.collection.outcome).toBe('success');
    expect(harness.requests.map((entry) => entry.url)).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/7002',
      'https://boards-api.greenhouse.io/v1/boards/example-platform/departments',
      'https://boards-api.greenhouse.io/v1/boards/example-platform/jobs/7003',
    ]);
    expect(
      harness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual([
      'acmecloud:7001',
      'acmecloud:7002',
      'example-platform:7003',
    ]);
    expect(harness.committed[0]?.content.description.text).toContain(
      'Inline description already present.',
    );
  });

  it('decodes Greenhouse departments index, deduplicates multi-department jobs, and filters before detail fetch', async () => {
    const multiDepartmentSharedJob = makeLightweightIndexJob({
      id: 8001,
      title: 'Cloud Platform Engineer',
      location: { name: 'Berlin, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8001',
      departments: undefined,
    });
    const excludedByMergedDeptJob = makeLightweightIndexJob({
      id: 8002,
      title: 'Revenue Systems Engineer',
      location: { name: 'Berlin, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8002',
      departments: undefined,
    });
    const noDepartmentKeptJob = makeLightweightIndexJob({
      id: 8003,
      title: 'Full-Stack Developer',
      location: { name: 'Remote - Europe' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8003',
      departments: undefined,
    });
    const noDepartmentNonEngineeringJob = makeLightweightIndexJob({
      id: 8004,
      title: 'Warehouse Operator',
      location: { name: 'Berlin, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8004',
      departments: undefined,
    });
    const nonTargetDepartmentJob = makeLightweightIndexJob({
      id: 8005,
      title: 'Payroll Team Lead',
      location: { name: 'Munich, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8005',
      departments: undefined,
    });
    const titleExcludedEngineeringJob = makeLightweightIndexJob({
      id: 8006,
      title: 'Principal Backend Engineer',
      location: { name: 'Berlin, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8006',
      departments: undefined,
    });
    const tokenBoundaryMissJob = makeLightweightIndexJob({
      id: 8007,
      title: 'Cargo Operations Manager',
      location: { name: 'Berlin, Germany' },
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8007',
      departments: undefined,
    });
    const blankDepartmentFailOpenJob = makeLightweightIndexJob({
      id: 8008,
      title: 'Go Backend Specialist',
      location: null,
      absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8008',
      departments: undefined,
    });

    const departmentsPayload = {
      departments: [
        {
          id: 10,
          name: 'Legal',
          jobs: [multiDepartmentSharedJob],
        },
        {
          id: 11,
          name: 'Core Engineering',
          jobs: [
            excludedByMergedDeptJob,
            titleExcludedEngineeringJob,
            tokenBoundaryMissJob,
          ],
        },
        {
          id: 12,
          name: 'Cloud Platform',
          jobs: [multiDepartmentSharedJob],
        },
        {
          id: 13,
          name: 'Enterprise Sales',
          jobs: [excludedByMergedDeptJob, nonTargetDepartmentJob],
        },
        {
          id: null,
          name: 'No Department',
          jobs: [noDepartmentKeptJob, noDepartmentNonEngineeringJob],
        },
        {
          id: 14,
          name: '   ',
          jobs: [blankDepartmentFailOpenJob],
        },
      ],
    };

    const detailById = new Map<number, Record<string, unknown>>([
      [
        8001,
        makeGreenhouseJob({
          id: 8001,
          title: 'Cloud Platform Engineer',
          location: { name: 'Berlin, Germany' },
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8001',
          content: '&lt;p&gt;Build multi-region platform services.&lt;/p&gt;',
        }),
      ],
      [
        8003,
        makeGreenhouseJob({
          id: 8003,
          title: 'Full-Stack Developer',
          location: { name: 'Remote - Europe' },
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8003',
          content: '&lt;p&gt;Build TypeScript web apps.&lt;/p&gt;',
        }),
      ],
      [
        8008,
        makeGreenhouseJob({
          id: 8008,
          title: 'Go Backend Specialist',
          location: null,
          absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/8008',
          content: '&lt;p&gt;Maintain Go APIs.&lt;/p&gt;',
        }),
      ],
    ]);

    const harness = createFeedHarness({
      boards: ['acmecloud'],
      departmentIncludeKeywords: ['engineering', 'platform'],
      departmentExcludeKeywords: ['sales'],
      locationIncludeKeywords: ['germany', 'remote'],
      titleIncludeKeywords: ['engineer', 'developer', 'go'],
      titleExcludeKeywords: ['principal'],
      respond: (url, _attemptIndex, headersAt) => {
        if (
          url ===
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments'
        ) {
          return jsonAttempt(departmentsPayload, headersAt);
        }
        const match = /\/jobs\/(\d+)$/u.exec(url);
        const id = match?.[1] === undefined ? NaN : Number(match[1]);
        const detail = detailById.get(id);
        if (detail !== undefined) {
          return jsonAttempt(detail, headersAt);
        }
        return http404Attempt(headersAt);
      },
    });

    const result = await runFixtureFeed({
      deps: harness.deps,
      lease,
      runId: RUN_ID,
      settings: harness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(result.conclusion.collection.outcome).toBe('success');
    // 8001 appears in Legal + Cloud Platform -> deduplicated and fetched once;
    // 8002 appears in Core Engineering + Enterprise Sales -> excluded by merged Sales dept;
    // 8003 (No Department) & 8008 (blank dept) -> fail-open for departmentIncludeKeywords and pass titleIncludeKeywords;
    // 8004 (No Department, Warehouse Operator), 8005 (Payroll), 8006 (Principal), 8007 (Cargo) -> dropped before detail fetch.
    expect(harness.requests.map((entry) => entry.url)).toStrictEqual([
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/8001',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/8003',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/8008',
    ]);
    expect(
      harness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:8001', 'acmecloud:8003', 'acmecloud:8008']);
  });

  it('isolates malformed Greenhouse departments envelopes without aborting other boards', async () => {
    const isolated = createFeedHarness({
      boards: ['legacy-jobs-shape', 'bad-departments-type', 'acmecloud'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/boards/legacy-jobs-shape/')) {
          return jsonAttempt(
            { jobs: [makeGreenhouseJob({ id: 9001 })] },
            headersAt,
          );
        }
        if (url.includes('/boards/bad-departments-type/')) {
          return jsonAttempt({ departments: 'not-an-array' }, headersAt);
        }
        return jsonAttempt(
          makeGreenhouseDepartmentsEnvelope([
            {
              id: 1,
              name: 'Engineering',
              jobs: [makeGreenhouseJob({ id: 9002 })],
            },
          ]),
          headersAt,
        );
      },
    });

    const isolatedResult = await runFixtureFeed({
      deps: isolated.deps,
      lease,
      runId: RUN_ID,
      settings: isolated.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(isolatedResult.conclusion.collection.outcome).toBe('success');
    expect(
      isolated.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:9002']);

    const allMalformed = createFeedHarness({
      boards: ['legacy-jobs-shape', 'bad-departments-type'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.includes('/boards/legacy-jobs-shape/')) {
          return jsonAttempt({ jobs: [] }, headersAt);
        }
        return jsonAttempt({ departments: null }, headersAt);
      },
    });

    const allMalformedResult = await runFixtureFeed({
      deps: allMalformed.deps,
      lease,
      runId: RUN_ID,
      settings: allMalformed.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(allMalformed.committed).toHaveLength(0);
    expect(allMalformedResult.conclusion.collection.outcome).toBe('failed');
    expect(allMalformedResult.conclusion.collection.errorClass).toBe(
      'invalid_response',
    );
    expect(allMalformedResult.conclusion.stopCodes).toContain(
      'invalid_envelope',
    );
  });

  it('preserves existing Greenhouse ingestion behavior through SourceStrategy registry', async () => {
    const strategy = getSourceStrategy('greenhouse');
    expect(strategy.key).toBe('greenhouse');
    expect(strategy.commitMode).toBe('deferred_batches');
    expect(strategy.failIfAllBoardsSkipped).toBe(true);
    expect(strategy.expectedItems(greenhouseTestSettings)).toBe(0);
    expect(
      strategy.isAllowedTarget(greenhouseTestSettings, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      }),
    ).toBe(true);
    expect(
      strategy.isAllowedTarget(greenhouseTestSettings, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs',
        ),
      }),
    ).toBe(false);

    const merged = strategy.applyPrefilter?.(greenhouseTestSettings, {
      titleIncludeKeywords: ['engineer'],
      titleExcludeKeywords: ['principal'],
      locationIncludeKeywords: ['germany'],
    });
    expect(merged?.filters.titleIncludeKeywords).toStrictEqual(['engineer']);
    expect(merged?.filters.titleExcludeKeywords).toStrictEqual(['principal']);
    expect(merged?.filters.locationIncludeKeywords).toStrictEqual(['germany']);

    const harness = createFeedHarness({
      boards: ['acmecloud'],
      departmentIncludeKeywords: ['engineering'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.endsWith('/departments')) {
          return jsonAttempt(
            makeGreenhouseDepartmentsEnvelope([
              {
                id: 1,
                name: 'Engineering',
                jobs: [makeLightweightIndexJob({ id: 9901 })],
              },
            ]),
            headersAt,
          );
        }
        return jsonAttempt(
          makeGreenhouseJob({
            id: 9901,
            content: '&lt;p&gt;Greenhouse detail via registry.&lt;/p&gt;',
          }),
          headersAt,
        );
      },
    });

    const result = await runFixtureFeed({
      deps: harness.deps,
      lease,
      runId: RUN_ID,
      settings: harness.effective,
      signal: new AbortController().signal,
      health: undefined,
      workDeadlineMs: 300_000,
    });

    expect(result.conclusion.source).toBe('greenhouse');
    expect(result.conclusion.collection.outcome).toBe('success');
    expect(harness.committed).toHaveLength(1);
    expect(harness.committed[0]?.identity.externalId).toBe('acmecloud:9901');
  });
});
