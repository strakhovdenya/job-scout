import { deriveRecordId, type VacancyObservation } from '@job-scout/core';
import type { IngestionRepository, Lease } from '@job-scout/firestore';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveSourceSettings,
  type FeedPageInput,
  type SettingsFor,
} from '../config.ts';
import type {
  AttemptInput,
  AttemptResult,
  DispatchResponse,
} from '../http-contracts.ts';
import type { RunIngestionDeps } from '../run-contracts.ts';
import { runFixtureFeed } from '../run-feed.ts';
import {
  encodeGreenhouseEnvelope,
  greenhouseTestSettings,
  makeGreenhouseJob,
} from '../test-fixtures/greenhouse-feed/settings.ts';
import { trackedCommand } from '../test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from '../test-fixtures/jobicy-run/fixture-runtime.ts';
import {
  greenhouseFeedAdapter,
  greenhouseFeedRequest,
  readGreenhousePage,
} from './greenhouse.ts';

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

function createFeedHarness(options: {
  boards: readonly string[];
  maxRecords?: number;
  departmentIncludeKeywords?: readonly string[];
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

  const settingsInput: SettingsFor<'greenhouse'> = {
    ...greenhouseTestSettings,
    filters: {
      boards: [...options.boards],
      ...(options.departmentIncludeKeywords === undefined
        ? {}
        : {
            departmentIncludeKeywords: [...options.departmentIncludeKeywords],
          }),
    },
    budgets: {
      ...greenhouseTestSettings.budgets,
      ...(options.maxRecords === undefined
        ? {}
        : { maxRecords: options.maxRecords }),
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

describe('greenhouse feed adapter', () => {
  it('decodes HTML-escaped descriptions and quarantines malformed job items', async () => {
    expect(greenhouseFeedAdapter.key).toBe('greenhouse');
    expect(greenhouseFeedRequest(greenhouseTestSettings, 1)).toStrictEqual({
      source: 'greenhouse',
      phase: 'feed',
      url: 'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs?content=true',
    });

    const result = await readGreenhousePage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeGreenhouseEnvelope({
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
          meta: { total: 4 },
        }),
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
        body: encodeGreenhouseEnvelope({
          jobs: [
            makeGreenhouseJob({
              id: 10042,
              company_name: 'Acme Cloud GmbH',
              location: { name: 'Berlin, Germany (Hybrid)' },
              absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/10042',
              language: 'en',
              first_published: '2026-12-20T09:00:00-05:00',
              updated_at: '2026-12-28T14:30:00-05:00',
            }),
            makeGreenhouseJob({
              id: 10043,
              company_name: '   ',
              location: null,
              absolute_url: 'https://boards.greenhouse.io/acmecloud/jobs/10043',
              language: null,
              first_published: null,
              updated_at: null,
            }),
          ],
          meta: { total: 2 },
        }),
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
    const jobsPayload = {
      jobs: [
        makeGreenhouseJob({
          id: 1,
          title: 'Backend Engineer',
          departments: [{ id: 10, name: 'Core Engineering' }],
        }),
        makeGreenhouseJob({
          id: 2,
          title: 'Enterprise Account Executive',
          departments: [{ id: 11, name: 'Enterprise Sales' }],
        }),
        makeGreenhouseJob({
          id: 3,
          title: 'Generalist Software Developer',
          departments: [],
        }),
        makeGreenhouseJob({
          id: 4,
          title: 'Staff Systems Engineer',
          departments: undefined,
        }),
        makeGreenhouseJob({
          id: 5,
          title: 'Platform Infrastructure Engineer',
          departments: [
            { id: 12, name: 'Legal' },
            { id: 13, name: 'Cloud Platform' },
          ],
        }),
      ],
    };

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
            { jobs: [makeGreenhouseJob({ id: 2001 })] },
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
          {
            jobs: [
              makeGreenhouseJob({
                id: 3001,
                company_name: 'Example Platform Inc',
                absolute_url:
                  'https://boards.greenhouse.io/example-platform/jobs/3001',
              }),
            ],
          },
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
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs?content=true',
    );
    expect(visitedUrls).toContain(
      'https://boards-api.greenhouse.io/v1/boards/migrated-board/jobs?content=true',
    );
    expect(visitedUrls).toContain(
      'https://boards-api.greenhouse.io/v1/boards/flaky-board/jobs?content=true',
    );
    expect(visitedUrls.at(-1)).toBe(
      'https://boards-api.greenhouse.io/v1/boards/example-platform/jobs?content=true',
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
            {
              jobs: [
                makeGreenhouseJob({ id: 2011 }),
                makeGreenhouseJob({ id: 2012 }),
              ],
            },
            headersAt,
          );
        }
        return jsonAttempt(
          {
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
          return jsonAttempt({ jobs: [], meta: { total: 0 } }, headersAt);
        }
        return jsonAttempt(
          { jobs: [makeGreenhouseJob({ id: 4001 })] },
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
      'https://boards-api.greenhouse.io/v1/boards/empty-board/jobs?content=true',
      'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs?content=true',
    ]);
    expect(
      emptyThenHealthy.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acmecloud:4001']);

    const emptyThenBroken = createFeedHarness({
      boards: ['empty-board', 'migrated-board'],
      respond: (url, _attemptIndex, headersAt) =>
        url.includes('/boards/empty-board/')
          ? jsonAttempt({ jobs: [], meta: { total: 0 } }, headersAt)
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
      'https://boards-api.greenhouse.io/v1/boards/empty-board/jobs?content=true',
      'https://boards-api.greenhouse.io/v1/boards/migrated-board/jobs?content=true',
    ]);
  });
});
