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
import type { SourceErrorCode } from '../../source-error.ts';
import {
  ashbyTestSettings,
  encodeAshbyEnvelope,
  makeAshbyJob,
} from '../../test-fixtures/ashby-feed/settings.ts';
import { trackedCommand } from '../../test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from '../../test-fixtures/jobicy-run/fixture-runtime.ts';
import { readAshbyPage } from './ashby.ts';

const OBSERVED_AT = '2026-12-30T10:00:00.000Z';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_REVISION = 'ashby-test-v1';

const lease: Lease = {
  datasetId: '4173e788-c529-4027-84c6-b3957b8651fb',
  generation: 0,
  token: '630735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2026-12-30T10:30:00.000Z',
};

const baseInput: FeedPageInput<'ashby'> = {
  settings: ashbyTestSettings,
  cursor: null,
  remainingItems: 100,
  observedAt: OBSERVED_AT,
  runId: RUN_ID,
  policyRevision: POLICY_REVISION,
};

function jsonAttempt(payload: unknown, headersAt: string): AttemptResult {
  const body = encodeAshbyEnvelope(payload);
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

function createAshbyFeedHarness(options: {
  boards: readonly string[];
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

  const settingsInput: SettingsFor<'ashby'> = {
    ...ashbyTestSettings,
    filters: {
      boards: [...options.boards],
    },
  };

  const resolved = withRunFixture(runFixtureEnvironment, (runtime) =>
    resolveSourceSettings({
      runtime,
      source: 'ashby',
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

describe('ashby feed adapter', () => {
  it('ingests listed Ashby jobs across boards with pre-filtering, URL and description fallbacks', async () => {
    const filteredSettings: SettingsFor<'ashby'> = {
      ...ashbyTestSettings,
      filters: {
        boards: ['acme-cloud', 'example.io'],
        departmentIncludeKeywords: ['engineering', 'platform'],
        departmentExcludeKeywords: ['sales'],
        locationIncludeKeywords: ['germany', 'europe'],
        titleIncludeKeywords: ['engineer', 'ai'],
        titleExcludeKeywords: ['principal', 'rf'],
      },
    };

    const seenRequests: { source: string; phase: string; url: string }[] = [];

    const board1Payload = {
      apiVersion: '1',
      jobs: [
        // 1. Primary happy path: secondaryLocations match, jobUrl preferred, descriptionPlain preferred
        makeAshbyJob({
          id: 'job-1',
          title: 'Senior Backend Engineer (TypeScript)',
          department: 'Core Engineering',
          team: 'API',
          location: 'Remote - US',
          secondaryLocations: [{ location: 'Berlin, Germany' }],
          publishedAt: '2026-12-28T10:15:00.000+02:00',
          isListed: true,
          isRemote: true,
          workplaceType: 'Remote',
          jobUrl: 'https://jobs.ashbyhq.com/acme-cloud/job-1',
          applyUrl: 'https://jobs.ashbyhq.com/acme-cloud/job-1/application',
          descriptionPlain: 'Plain text role description for TypeScript APIs.',
          descriptionHtml: '<p>HTML fallback that should not be preferred.</p>',
        }),
        // 2. Unlisted job must be excluded before filtering/normalization
        makeAshbyJob({
          id: 'job-unlisted',
          title: 'Senior Backend Engineer',
          department: 'Engineering',
          location: 'Berlin, Germany',
          isListed: false,
        }),
        // 3. Excluded department wins over matching team
        makeAshbyJob({
          id: 'job-sales',
          title: 'Solutions Engineer',
          department: 'Enterprise Sales',
          team: 'Engineering',
          location: 'Berlin, Germany',
          isListed: true,
        }),
        // 4. Non-matching department & team excluded
        makeAshbyJob({
          id: 'job-legal',
          title: 'AI Policy Engineer',
          department: 'Legal',
          team: 'Compliance',
          location: 'Berlin, Germany',
          isListed: true,
        }),
        // 5. Non-matching primary and secondary locations excluded
        makeAshbyJob({
          id: 'job-us-only',
          title: 'Senior Backend Engineer',
          department: 'Engineering',
          location: 'Austin, TX',
          secondaryLocations: [{ location: 'San Francisco, CA' }],
          isListed: true,
        }),
        // 6. Title exclude keyword drops matching role
        makeAshbyJob({
          id: 'job-principal',
          title: 'Principal Backend Engineer',
          department: 'Engineering',
          location: 'Berlin, Germany',
          isListed: true,
        }),
        // 7. Token boundary check: "ai" must not match inside "email"
        makeAshbyJob({
          id: 'job-email-boundary',
          title: 'Email Lifecycle Specialist',
          department: 'Platform',
          location: 'Berlin, Germany',
          isListed: true,
        }),
        // 8. Token boundary check ("rf" must not match "performance"), team matches departmentInclude,
        //    missing location fails open, jobUrl absent -> applyUrl fallback, blank descriptionPlain -> descriptionHtml fallback
        makeAshbyJob({
          id: 'job-html-fallback',
          title: 'Performance Engineer',
          department: null,
          team: 'Cloud Platform',
          location: null,
          secondaryLocations: [],
          isListed: true,
          isRemote: false,
          workplaceType: null,
          jobUrl: null,
          applyUrl:
            'https://jobs.ashbyhq.com/acme-cloud/job-html-fallback/application',
          descriptionPlain: '   ',
          descriptionHtml:
            '<h2>Role</h2><p>Optimize &amp; profile Node.js services.</p><script>alert(1)</script>',
        }),
        // 9. Fail-open when both department and team are missing; missing descriptions + invalid publishedAt diagnostics
        makeAshbyJob({
          id: 'job-missing-desc',
          title: 'Applied AI Engineer',
          department: null,
          team: '   ',
          location: 'Munich, Germany',
          secondaryLocations: [],
          publishedAt: 'not-a-timestamp',
          isListed: true,
          jobUrl: 'https://jobs.ashbyhq.com/acme-cloud/job-missing-desc',
          applyUrl: null,
          descriptionPlain: null,
          descriptionHtml: null,
        }),
      ],
    };

    const page1 = await readAshbyPage(
      { ...baseInput, settings: filteredSettings, cursor: null },
      (request) => {
        seenRequests.push(request);
        return Promise.resolve({
          ok: true,
          headersAt: OBSERVED_AT,
          body: encodeAshbyEnvelope(board1Payload),
        });
      },
    );

    expect(seenRequests[0]).toStrictEqual({
      source: 'ashby',
      phase: 'feed',
      url: 'https://api.ashbyhq.com/posting-api/job-board/acme-cloud',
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
        source: 'ashby',
        externalId: 'acme-cloud:job-1',
        recordId: deriveRecordId('ashby', 'acme-cloud:job-1'),
      });
      expect(observation.origin.listingUrl).toBe(
        'https://jobs.ashbyhq.com/acme-cloud/job-1',
      );
      expect(observation.content.application).toStrictEqual({
        destination: {
          kind: 'employer_ats',
          url: 'https://jobs.ashbyhq.com/acme-cloud/job-1',
        },
        applicationEmail: null,
        generalContactEmail: null,
      });
      expect(observation.content.sourceEmployerKey).toBe('acme-cloud');
      expect(observation.content.employerName).toBe('acme-cloud');
      expect(observation.content.description.coverage).toBe('full_as_supplied');
      expect(observation.content.description.text).toContain(
        'Plain text role description for TypeScript APIs.',
      );
      expect(observation.content.description.text).not.toContain(
        'HTML fallback',
      );
      expect(observation.content.locationText).toContain('Remote - US');
      expect(observation.content.locationText).toContain('Berlin, Germany');
      expect(observation.content.workLocation.kind).toBe('wording');
      expect(observation.content.postingLanguage).toStrictEqual({
        kind: 'unknown',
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
      expect(observation.content.timezones).toStrictEqual({ kind: 'unknown' });
      expect(observation.publishedAt).toBe('2026-12-28T08:15:00.000Z');
      expect(observation.diagnostics).toStrictEqual([]);
    }

    expect(second?.ok).toBe(true);
    if (second?.ok) {
      const { observation } = second;
      expect(observation.identity.externalId).toBe(
        'acme-cloud:job-html-fallback',
      );
      expect(observation.origin.listingUrl).toBe(
        'https://jobs.ashbyhq.com/acme-cloud/job-html-fallback/application',
      );
      expect(observation.content.application.destination).toStrictEqual({
        kind: 'employer_ats',
        url: 'https://jobs.ashbyhq.com/acme-cloud/job-html-fallback/application',
      });
      expect(observation.content.description.coverage).toBe('full_as_supplied');
      expect(observation.content.description.text).toContain(
        'Optimize & profile Node.js services.',
      );
      expect(observation.content.description.text).not.toContain('<script>');
      expect(observation.content.description.text).not.toContain('alert(1)');
      expect(observation.content.description.text).not.toContain('<p>');
      expect(observation.content.locationText).toBeNull();
      expect(observation.content.workLocation).toStrictEqual({
        kind: 'unknown',
      });
    }

    expect(third?.ok).toBe(true);
    if (third?.ok) {
      const { observation } = third;
      expect(observation.identity.externalId).toBe(
        'acme-cloud:job-missing-desc',
      );
      expect(observation.content.description.coverage).toBe('missing');
      expect(observation.publishedAt).toBeNull();
      expect(observation.diagnostics).toContain('description_missing');
      expect(observation.diagnostics).toContain('invalid_publication_date');
    }

    // Page 2 advances to the second configured board and terminates cursor
    const board2Payload = {
      apiVersion: '1',
      jobs: [
        makeAshbyJob({
          id: 'job-20',
          title: 'Fullstack Engineer',
          department: 'Engineering',
          location: 'Remote - Europe',
          jobUrl: 'https://jobs.ashbyhq.com/example.io/job-20',
        }),
        makeAshbyJob({
          id: 'job-21',
          title: 'Backend Engineer',
          department: 'Engineering',
          location: 'Remote - Europe',
          jobUrl: 'https://jobs.ashbyhq.com/example.io/job-21',
        }),
      ],
    };

    const page2 = await readAshbyPage(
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
          body: encodeAshbyEnvelope(board2Payload),
        });
      },
    );

    expect(seenRequests[1]).toStrictEqual({
      source: 'ashby',
      phase: 'feed',
      url: 'https://api.ashbyhq.com/posting-api/job-board/example.io',
    });
    expect(page2.ok).toBe(true);
    if (!page2.ok) {
      return;
    }
    expect(page2.next).toBeNull();
    expect(page2.returnedCount).toBe(1);
    expect(page2.items).toHaveLength(1);
    if (page2.items[0]?.ok) {
      expect(page2.items[0].observation.identity.externalId).toBe(
        'example.io:job-20',
      );
    }
  });

  it('isolates failing Ashby boards and malformed job records while aborting on fatal errors', async () => {
    const isolatedErrorCodes: readonly SourceErrorCode[] = [
      'http_error',
      'provider_unavailable',
      'timeout',
      'body_limit',
      'invalid_media_type',
      'transport',
    ];

    for (const errorCode of isolatedErrorCodes) {
      const skipped = await readAshbyPage(baseInput, () =>
        Promise.resolve({
          ok: false,
          error: { kind: errorCode },
          httpStatus: errorCode === 'http_error' ? 404 : null,
        }),
      );
      expect(skipped, `isolated board error ${errorCode}`).toStrictEqual({
        ok: true,
        returnedCount: 0,
        items: [],
        next: { kind: 'page', value: 2 },
        skippedBoardError: errorCode,
      });
    }

    const malformedEnvelopes = [
      { label: 'invalid JSON syntax', body: new TextEncoder().encode('{bad') },
      {
        label: 'non-array jobs property',
        body: encodeAshbyEnvelope({ jobs: 'not-an-array' }),
      },
      { label: 'null JSON payload', body: encodeAshbyEnvelope(null) },
    ];
    for (const testCase of malformedEnvelopes) {
      const skipped = await readAshbyPage(baseInput, () =>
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

    // Valid empty board is healthy (no skippedBoardError) and advances to next board
    const emptyBoard = await readAshbyPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeAshbyEnvelope({ apiVersion: '1', jobs: [] }),
      }),
    );
    expect(emptyBoard).toStrictEqual({
      ok: true,
      returnedCount: 0,
      items: [],
      next: { kind: 'page', value: 2 },
    });

    // Fatal / control errors abort instead of skipping
    const fatalErrorCodes: readonly SourceErrorCode[] = [
      'cancelled',
      'access_denied',
      'rate_limit',
      'time_cap',
    ];
    for (const fatalCode of fatalErrorCodes) {
      const aborted = await readAshbyPage(baseInput, () =>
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

    // Malformed individual job records are isolated via diagnostics without losing valid sibling jobs
    const mixedBoard = await readAshbyPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: OBSERVED_AT,
        body: encodeAshbyEnvelope({
          apiVersion: '1',
          jobs: [
            makeAshbyJob({ id: 'valid-1' }),
            makeAshbyJob({ id: '   ', title: 'Blank ID Role' }),
            makeAshbyJob({ id: 'blank-title', title: '   ' }),
            makeAshbyJob({
              id: 'unsafe-url',
              jobUrl: 'http://insecure.example/job',
              applyUrl: null,
            }),
            null,
          ],
        }),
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
        'acme-cloud:valid-1',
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

    // End-to-end feed run: skips 404 board and commits surviving boards
    const partialHarness = createAshbyFeedHarness({
      boards: ['acme-cloud', 'migrated-board', 'example.io'],
      respond: (url, _attemptIndex, headersAt) => {
        if (url.endsWith('/migrated-board')) {
          return http404Attempt(headersAt);
        }
        if (url.endsWith('/acme-cloud')) {
          return jsonAttempt(
            {
              apiVersion: '1',
              jobs: [makeAshbyJob({ id: 'board-a-1' })],
            },
            headersAt,
          );
        }
        return jsonAttempt(
          {
            apiVersion: '1',
            jobs: [
              makeAshbyJob({
                id: 'board-b-1',
                jobUrl: 'https://jobs.ashbyhq.com/example.io/board-b-1',
              }),
            ],
          },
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

    expect(partialResult.conclusion.source).toBe('ashby');
    expect(partialResult.conclusion.collection.outcome).toBe('success');
    expect(
      partialHarness.committed.map((item) => item.identity.externalId),
    ).toStrictEqual(['acme-cloud:board-a-1', 'example.io:board-b-1']);

    // End-to-end feed run: fails source when every configured board is skipped
    const allFailedHarness = createAshbyFeedHarness({
      boards: ['migrated-board', 'corrupt-board'],
      respond: (url, _attemptIndex, headersAt) =>
        url.endsWith('/migrated-board')
          ? http404Attempt(headersAt)
          : rawAttempt('{not-valid-json', headersAt),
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
    expect(allFailedResult.conclusion.source).toBe('ashby');
    expect(allFailedResult.conclusion.collection.outcome).toBe('failed');
    expect(allFailedResult.conclusion.stopCodes).not.toContain('exhausted');
  });
});
