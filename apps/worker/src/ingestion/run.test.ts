import {
  loadRuntimeConfig,
  type AttemptId,
  type IngestionRun,
  type SourceHealth,
} from '@job-scout/core';
import {
  IngestionFinalizationUncertain,
  type IngestionRepository,
  type Lease,
} from '@job-scout/firestore';
import { expect, it, vi } from 'vitest';
import { resolveSourceSettings, type SettingsFor } from './config.ts';
import type { AttemptInput, AttemptResult } from './http-contracts.ts';
import {
  runIngestionPass,
  type RunIngestionDeps,
  type RunIngestionInput,
} from './run.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from './test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
  invalidEnvelopeBody,
  laterCursor,
  overDeliveredEnvelope,
} from './test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';
import {
  noCost,
  ordinaryCredit,
  trackedCommand,
} from './test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from './test-fixtures/jobicy-run/fixture-runtime.ts';

const target = {
  environment: 'test',
  emulatorHost: '127.0.0.1:8080',
  projectId: 'demo-job-scout-test',
} as const;
const lease: Lease = {
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  generation: 0,
  token: '530735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2026-11-30T10:08:00.000Z',
};
const response503: AttemptResult = {
  kind: 'failed',
  reason: 'transport',
  bytesRead: 17,
  response: {
    status: 503,
    headersAt: observedAt,
    retryAfter: { kind: 'delay_seconds', seconds: 6 },
  },
};
const emptyPage = fixturePageAttempt(feedEnvelope([]));

it.each([
  ['JOBSCOUT_ENV', 'local'],
  ['JOBSCOUT_PROVIDER_MODE', 'live_sources'],
  ['GOOGLE_CLOUD_PROJECT', 'demo-job-scout'],
  ['FIRESTORE_EMULATOR_HOST', '127.0.0.1:8090'],
  ['JOBSCOUT_MOCK_AUTH', 'invalid'],
])('keeps all Worker fixture effects behind the %s check', (key, value) => {
  const env = { ...runFixtureEnvironment, [key]: value };
  const sdk = vi.fn();
  const verifier = vi.fn();
  const probe = vi.fn();
  const reset = vi.fn();
  const close = vi.fn();
  expect(() => {
    withRunFixture(env, () => {
      sdk();
      verifier();
      probe();
      reset();
    });
  }).toThrow(key);
  expect(() => {
    withRunFixture(env, () => {
      reset();
      close();
    });
  }).toThrow(key);
  for (const effect of [sdk, verifier, probe, reset, close]) {
    expect(effect).not.toHaveBeenCalled();
  }
});

function scriptedPass({
  results = [emptyPage],
  settings = fixtureSettings,
  deadlineMs = 420_000,
  passId = runId,
}: {
  results?: readonly AttemptResult[];
  settings?: SettingsFor<'jobicy'>;
  deadlineMs?: number;
  passId?: string;
} = {}) {
  let seed: IngestionRun | undefined;
  let elapsedMs = 0;
  const command = trackedCommand(deadlineMs);
  const health: SourceHealth = {
    source: 'jobicy',
    collection: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastUsefulPartialAt: null,
      consecutiveFailures: 0,
      lastErrorClass: null,
      retryNotBefore: null,
    },
    status: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastUsefulPartialAt: null,
      consecutiveFailures: 0,
      lastErrorClass: null,
      retryNotBefore: null,
    },
    consecutiveOperationalFailures: 0,
    blockedReason: null,
    suspensionReason: null,
    retryReceiptUncertain: null,
    statusApplication: { batch: null, recoveryRequired: false },
  };
  const clock = () =>
    new Date(Date.parse(observedAt) + elapsedMs).toISOString();
  const repository = {
    acquireLease: vi
      .fn<IngestionRepository['acquireLease']>()
      .mockResolvedValue({ ok: true, lease }),
    releaseLease: vi
      .fn<IngestionRepository['releaseLease']>()
      .mockResolvedValue(undefined),
    startRun: vi
      .fn<IngestionRepository['startRun']>()
      .mockImplementation((_lease, run) => {
        seed = run;
        return Promise.resolve({ kind: 'started', run });
      }),
    reserveAttempt: vi
      .fn<IngestionRepository['reserveAttempt']>()
      .mockImplementation((input) => {
        const {
          runId,
          source,
          phase,
          requestOrdinal,
          attemptNumber,
          maxBodyBytes,
        } = input;
        return Promise.resolve({
          ok: true,
          maxBodyBytes,
          attemptId: { runId, source, phase, requestOrdinal, attemptNumber },
        });
      }),
    checkAttemptAdmission: vi
      .fn<IngestionRepository['checkAttemptAdmission']>()
      .mockResolvedValue({ ok: true }),
    commitAttemptReceipt: vi
      .fn<IngestionRepository['commitAttemptReceipt']>()
      .mockImplementation(({ attemptId, receipt }) =>
        Promise.resolve({
          kind: 'committed',
          delta: {
            feedBytes: attemptId.phase === 'feed' ? receipt.bytesRead : 0,
            statusBytes: attemptId.phase === 'status' ? receipt.bytesRead : 0,
            retryNotBefore: receipt.retryNotBefore,
          },
        }),
      ),
    commitObservations: vi
      .fn<IngestionRepository['commitObservations']>()
      .mockImplementation((input) =>
        Promise.resolve({
          kind: 'committed',
          delta: {
            fetched: input.fetchedDelta,
            capacityDeferredRecords: 0,
            committed: {
              newRecords: input.observations.length,
              modifiedRecords: 0,
              unchangedRecords: 0,
              dateOnlyRecords: 0,
              duplicatePairs: 0,
              openChecks: 0,
              closedChecks: 0,
              unknownChecks: 0,
            },
          },
        }),
      ),
    finishRun: vi
      .fn<IngestionRepository['finishRun']>()
      .mockImplementation((_lease, _id, conclusion) => {
        if (seed === undefined) {
          throw new Error('Expected run admission before finalization');
        }
        const outcome = conclusion.sources[0]?.collection.outcome;
        let result: IngestionRun['result'] = 'partial';
        if (conclusion.kind === 'cancel') {
          result = 'cancelled';
        } else if (outcome === 'success') {
          result = 'success';
        } else if (outcome === 'failed') {
          result = 'failed';
        }
        return Promise.resolve({ ...seed, result, endedAt: clock() });
      }),
    resumeCollection: vi.fn<IngestionRepository['resumeCollection']>(),
    readHealth: vi
      .fn<IngestionRepository['readHealth']>()
      .mockResolvedValue([health]),
    listRuns: vi.fn<IngestionRepository['listRuns']>(),
  } satisfies IngestionRepository;

  const transport = recordFixtureCli({ results });
  const attempt = vi.fn<RunIngestionDeps['attempt']>((input) =>
    transport.attempt(input),
  );
  const controller = new AbortController();
  const input: RunIngestionInput = {
    mode: 'offline',
    target,
    signal: controller.signal,
    settings: resolveSourceSettings({
      runtime: loadRuntimeConfig({
        JOBSCOUT_ENV: 'test',
        JOBSCOUT_PROVIDER_MODE: 'offline',
        GOOGLE_CLOUD_PROJECT: target.projectId,
        FIRESTORE_EMULATOR_HOST: target.emulatorHost,
      }),
      source: 'jobicy',
      settings,
      now: observedAt,
    }),
  };
  const deps = {
    repository,
    command,
    attempt,
    now: clock,
    elapsedMs: () => elapsedMs,
    createRunId: () => passId,
    sleep: vi.fn<RunIngestionDeps['sleep']>((delay) => {
      elapsedMs += delay;
      return Promise.resolve();
    }),
    jitterMs: vi.fn(() => 125),
    runDueMaintenance: vi
      .fn<RunIngestionDeps['runDueMaintenance']>()
      .mockResolvedValue({ kind: 'ready' }),
  } satisfies RunIngestionDeps;
  return {
    input,
    deps,
    command,
    controller,
    repository,
    transport,
    health,
    advance(delta: number) {
      elapsedMs += delta;
    },
    run: () => runIngestionPass(input, deps),
  };
}

it('persists partial 503 accounting and admits only separately reserved retries', async () => {
  const fixture = scriptedPass({ results: [response503, emptyPage] });
  const { repository, deps, transport } = fixture;
  await fixture.run();

  const id = {
    runId,
    source: 'jobicy',
    phase: 'feed',
    requestOrdinal: 0,
  } as const;
  expect(repository.reserveAttempt).toHaveBeenCalledTimes(2);
  expect(
    repository.reserveAttempt.mock.calls.map(([reservation]) => reservation),
  ).toMatchObject([
    { sequence: 0, requestOrdinal: 0, attemptNumber: 1 },
    { sequence: 2, requestOrdinal: 0, attemptNumber: 2 },
  ]);
  expect(
    repository.commitAttemptReceipt.mock.calls.map(([input]) => input),
  ).toMatchObject([
    {
      sequence: 1,
      attemptId: { ...id, attemptNumber: 1 },
      receipt: {
        outcome: 'failed',
        status: 503,
        bytesRead: 17,
        retryNotBefore: '2026-11-30T10:00:06.000Z',
      },
    },
    { sequence: 3, attemptId: { ...id, attemptNumber: 2 } },
  ]);
  expect(deps.sleep).toHaveBeenCalledExactlyOnceWith(
    6125,
    fixture.controller.signal,
  );
  expect(deps.jitterMs).toHaveBeenCalledTimes(1);
  expect(transport.start).toHaveBeenCalledTimes(2);
});

it('charges unsent after interrupted DNS and blocks unknown Retry-After on takeover', async () => {
  const fixture = scriptedPass();
  fixture.repository.checkAttemptAdmission.mockResolvedValue({
    ok: false,
    reason: 'lease_lost',
  });
  await fixture.run();
  expect(fixture.transport.start).not.toHaveBeenCalled();
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
  expect(
    fixture.repository.commitAttemptReceipt,
  ).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      receipt: {
        outcome: 'not_dispatched',
        failure: 'admission_refused',
        status: null,
        bytesRead: 0,
        retryNotBefore: null,
      },
    }),
  );

  const replacement = scriptedPass();
  const outstanding: AttemptId = {
    runId: 'a31b9c2d-3f86-4fb5-abc8-91ffa9c7a1bd',
    source: 'jobicy',
    phase: 'feed',
    requestOrdinal: 0,
    attemptNumber: 1,
  };
  replacement.health.retryReceiptUncertain = outstanding;
  await replacement.run();
  expect(replacement.transport.start).not.toHaveBeenCalled();
  expect(replacement.repository.reserveAttempt).not.toHaveBeenCalled();
});

it('separates returned validated repeat and committed counts across rejected and repeated pages', async () => {
  const rejected = scriptedPass({
    results: [fixturePageAttempt(overDeliveredEnvelope)],
  });
  await rejected.run();
  expect(rejected.transport.start).toHaveBeenCalledTimes(1);
  expect(rejected.repository.commitObservations).toHaveBeenCalledTimes(1);
  expect(
    rejected.repository.commitObservations.mock.calls[0]?.[0],
  ).toMatchObject({
    observations: [],
    fetchedDelta: {
      recordsReturned: 51,
      validatedFeedObservations: 0,
      invalidItems: 0,
      repeatItems: 0,
    },
  });

  const sameItems = [
    fixtureVacancy,
    { ...fixtureVacancy, jobTitle: 'Later content' },
    null,
  ];
  const repeated = scriptedPass({
    results: [
      fixturePageAttempt(feedEnvelope(sameItems, firstCursor)),
      fixturePageAttempt(feedEnvelope(sameItems, laterCursor)),
    ],
  });
  repeated.repository.commitObservations.mockImplementationOnce(
    ({ fetchedDelta }) =>
      Promise.resolve({
        kind: 'committed',
        delta: {
          fetched: fetchedDelta,
          capacityDeferredRecords: 0,
          committed: {
            newRecords: 0,
            modifiedRecords: 0,
            unchangedRecords: 0,
            dateOnlyRecords: 0,
            duplicatePairs: 0,
            openChecks: 0,
            closedChecks: 0,
            unknownChecks: 0,
          },
        },
      }),
  );
  await repeated.run();
  expect(
    repeated.repository.commitObservations.mock.calls.map(([input]) => input),
  ).toMatchObject([
    {
      observations: [],
      fetchedDelta: {
        recordsReturned: 3,
        validatedFeedObservations: 2,
        invalidItems: 1,
        repeatItems: 1,
      },
    },
    {
      observations: [{ content: { title: fixtureVacancy.jobTitle } }],
      fetchedDelta: { recordsReturned: 0 },
    },
    {
      observations: [],
      fetchedDelta: {
        recordsReturned: 3,
        validatedFeedObservations: 2,
        invalidItems: 1,
        repeatItems: 2,
      },
    },
  ]);
});

it('reports budget priority and reserves bounded terminal accounting', async () => {
  const fixture = scriptedPass({
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor))],
  });
  const signal = fixture.controller.signal;
  const order: string[] = [];
  fixture.deps.runDueMaintenance.mockImplementation(() => {
    if (fixture.transport.start.mock.calls.length === 0) {
      return Promise.resolve({ kind: 'ready' });
    }
    order.push('maintenance');
    const { used, held } = fixture.command;
    const remaining = {
      reads: ordinaryCredit.reads - used.reads - held.reads,
      writes: ordinaryCredit.writes - used.writes - held.writes,
      deletes: ordinaryCredit.deletes - used.deletes - held.deletes,
    };
    const work = fixture.command.tryReserve('work', remaining);
    if (work === null) {
      throw new Error(
        'Expected the current discretionary credit for fixture maintenance',
      );
    }
    work.charge(remaining);
    work.releaseUnused();
    fixture.advance(415_000);
    return Promise.resolve({
      kind: 'cleanup_pending',
      reason: 'cleanup_pending',
    });
  });
  fixture.repository.finishRun.mockImplementation((_lease, id, conclusion) => {
    order.push('finish');
    const hold = fixture.command.tryReserve('finalization', {
      reads: 64,
      writes: 16,
      deletes: 0,
    });
    if (hold === null) {
      throw new Error('Discretionary work consumed the finalization reserve');
    }
    hold.charge({ reads: 2, writes: 1, deletes: 0 });
    hold.releaseUnused();
    expect(conclusion.sources[0]?.stopCodes).toContain('cleanup_pending');
    const run = fixture.repository.startRun.mock.calls[0]?.[1];
    if (run === undefined) {
      throw new Error('Expected a terminal run to finalize');
    }
    return Promise.resolve({
      ...run,
      id,
      result: 'partial',
      endedAt: fixture.deps.now(),
    });
  });
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 2,
    run: { result: 'partial' },
  });
  expect(order).toEqual(['maintenance', 'finish']);
  expect(fixture.deps.runDueMaintenance).toHaveBeenCalledWith(
    expect.objectContaining({ signal }),
  );
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
  expect(fixture.command.held).toEqual(noCost);
});

it('blocks the retry before a second start if its work allowance is exhausted', async () => {
  const fixture = scriptedPass({ results: [response503] });
  const reserve = fixture.command.tryReserve.getMockImplementation();
  fixture.command.tryReserve.mockImplementation((bucket, bound) => {
    if (
      bucket === 'work' &&
      fixture.repository.commitAttemptReceipt.mock.calls.length > 0
    ) {
      return null;
    }
    return reserve?.(bucket, bound) ?? null;
  });
  await fixture.run();
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
  expect(
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
  ).toContain('firestore_cap');
});

it('keeps a default 429 wait across passes and skips a retry past the feed deadline', async () => {
  const response: AttemptResult = {
    kind: 'http_error',
    bytesRead: 0,
    response: { status: 429, headersAt: observedAt, retryAfter: null },
  };
  const first = scriptedPass({ results: [response] });
  await first.run();
  expect(
    first.repository.commitAttemptReceipt.mock.calls[0]?.[0].receipt
      .retryNotBefore,
  ).toBe('2026-11-30T10:01:00.000Z');
  expect(first.transport.start).toHaveBeenCalledTimes(1);
  expect(first.deps.sleep).not.toHaveBeenCalled();

  const second = scriptedPass({
    passId: '26ae6cee-7f47-4cac-96de-b20418e45b1d',
  });
  second.health.collection.retryNotBefore = '2026-11-30T10:01:00.000Z';
  second.advance(5_000);
  await second.run();
  expect(second.repository.reserveAttempt).not.toHaveBeenCalled();
  expect(second.transport.start).not.toHaveBeenCalled();
  expect(second.deps.sleep).not.toHaveBeenCalled();
});

it.each([
  [
    'access denial',
    {
      kind: 'http_error',
      bytesRead: 0,
      response: { status: 403, headersAt: observedAt, retryAfter: null },
    },
    'access_denied',
  ],
  [
    'malformed body',
    {
      kind: 'json_body',
      bytesRead: invalidEnvelopeBody.length,
      body: invalidEnvelopeBody,
      response: { status: 200, headersAt: observedAt, retryAfter: null },
    },
    'invalid_envelope',
  ],
  [
    'size failure with retryable status',
    { ...response503, kind: 'failed', reason: 'body_limit' },
    'body_limit',
  ],
] as const)('refuses retries after %s', async (_scenario, response, stop) => {
  const fixture = scriptedPass({ results: [response] });
  await fixture.run();
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
  expect(
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
  ).toContain(stop);
});

it('admits no physical attempt when a replayed run or uncertain receipt owns the opportunity', async () => {
  const replay = scriptedPass();
  replay.repository.startRun.mockImplementation((_lease, run) =>
    Promise.resolve({
      kind: 'replayed',
      run,
    }),
  );
  await replay.run();
  expect(replay.transport.start).not.toHaveBeenCalled();
  expect(replay.repository.reserveAttempt).not.toHaveBeenCalled();

  const uncertain = scriptedPass({ results: [response503] });
  uncertain.repository.commitAttemptReceipt.mockResolvedValue({
    kind: 'uncertain',
    reason: 'commit_uncertain',
  });
  await uncertain.run();
  expect(uncertain.transport.start).toHaveBeenCalledTimes(1);
  expect(uncertain.repository.reserveAttempt).toHaveBeenCalledTimes(1);
});

it('keeps the physical start single-use even when the transport re-enters authorization', async () => {
  const fixture = scriptedPass();
  fixture.deps.attempt.mockImplementation(async (input: AttemptInput) => {
    const first = await input.authorizeAndStart(fixture.transport.start);
    expect(first.started).toBe(true);
    const replay = await input.authorizeAndStart(fixture.transport.start);
    expect(replay.started).toBe(false);
    return emptyPage;
  });
  await fixture.run();
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
});

it('emits safe uncertainty when finalization cannot confirm its stored terminal run', async () => {
  const fixture = scriptedPass();
  fixture.repository.finishRun.mockRejectedValue(
    new IngestionFinalizationUncertain(runId),
  );
  await expect(fixture.run()).resolves.toEqual(
    expect.objectContaining({
      kind: 'uncertain',
      runId,
      reason: 'commit_uncertain',
    }),
  );
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.releaseLease).not.toHaveBeenCalled();
});

it('refuses an overlapping invocation before any GET', async () => {
  const fixture = scriptedPass();
  fixture.repository.acquireLease.mockResolvedValue({
    ok: false,
    reason: 'overlap',
  });
  await expect(fixture.run()).resolves.toEqual({
    kind: 'refused',
    reason: 'overlap',
    exitCode: 1,
  });
  expect(fixture.transport.start).not.toHaveBeenCalled();
});

it('rechecks cancellation after DNS and preserves interrupt exit codes', async () => {
  for (const exitCode of [130, 143] as const) {
    const fixture = scriptedPass();
    fixture.deps.attempt.mockImplementation((request) => {
      fixture.controller.abort(exitCode);
      return fixture.transport.attempt(request);
    });

    await expect(fixture.run()).resolves.toMatchObject({
      kind: 'completed',
      exitCode,
      run: { result: 'cancelled' },
    });
    expect(fixture.transport.start).not.toHaveBeenCalled();
    expect(
      fixture.repository.commitAttemptReceipt.mock.calls[0]?.[0].receipt,
    ).toMatchObject({ outcome: 'not_dispatched', status: null, bytesRead: 0 });
  }
});

it('keeps absolute HTTP-date waits while retry backoff runs from settlement', async () => {
  const response: AttemptResult = {
    kind: 'failed',
    reason: 'transport',
    bytesRead: 17,
    response: {
      status: 503,
      headersAt: observedAt,
      retryAfter: { kind: 'http_date', at: '2026-11-30T10:00:01.000Z' },
    },
  };
  const fixture = scriptedPass({ results: [response, response] });
  fixture.deps.attempt.mockImplementation(async (input) => {
    const reply = await fixture.transport.attempt(input);
    fixture.advance(900);
    return reply;
  });
  await fixture.run();
  expect(fixture.deps.sleep).toHaveBeenCalledExactlyOnceWith(
    1125,
    fixture.controller.signal,
  );
  expect(
    fixture.repository.commitAttemptReceipt.mock.calls[0]?.[0].receipt
      .retryNotBefore,
  ).toBe('2026-11-30T10:00:01.000Z');
  expect(fixture.transport.start).toHaveBeenCalledTimes(2);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(2);
});

it('limits the next attempt to actual remaining bytes, spacing and the earlier work deadline', async () => {
  const first = fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor));
  const capacity = first.bytesRead + emptyPage.bytesRead;
  const settings: SettingsFor<'jobicy'> = {
    ...fixtureSettings,
    budgets: {
      ...fixtureSettings.budgets,
      maxFeedBodyBytes: first.bytesRead,
      maxFeedBytes: capacity,
      maxBytes: capacity + fixtureSettings.budgets.maxStatusBytes,
    },
  };
  const fixture = scriptedPass({
    results: [first, emptyPage],
    settings,
    deadlineMs: 7300,
  });
  fixture.deps.attempt.mockImplementation(async (input) => {
    const reply = await fixture.transport.attempt(input);
    fixture.advance(400);
    return reply;
  });
  await fixture.run();
  expect(fixture.deps.attempt.mock.calls.map(([input]) => input)).toMatchObject(
    [
      { maxBodyBytes: first.bytesRead, deadlineMs: 2300 },
      { maxBodyBytes: emptyPage.bytesRead, deadlineMs: 2300 },
    ],
  );
  expect(fixture.deps.sleep).toHaveBeenCalledExactlyOnceWith(
    600,
    fixture.controller.signal,
  );
  expect(fixture.transport.start).toHaveBeenCalledTimes(2);
});

it('keeps fetched-only effects before an uncertain observation commit and restarts at page one', async () => {
  const first = scriptedPass({
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor))],
  });
  const commit = first.repository.commitObservations.getMockImplementation();
  first.repository.commitObservations.mockImplementation((input) => {
    if (input.observations.length > 0) {
      return Promise.resolve({ kind: 'uncertain', reason: 'commit_uncertain' });
    }
    if (commit === undefined) {
      throw new Error('Missing fixture fetched-only response');
    }
    return commit(input);
  });
  await first.run();
  expect(
    first.repository.commitObservations.mock.calls.map(([input]) => input),
  ).toMatchObject([
    {
      observations: [],
      fetchedDelta: {
        pages: 1,
        recordsReturned: 1,
        validatedFeedObservations: 1,
      },
    },
    {
      observations: [{ identity: { externalId: '17' } }],
      fetchedDelta: { recordsReturned: 0 },
    },
  ]);
  expect(first.transport.start).toHaveBeenCalledTimes(1);
  const nextId = '26ae6cee-7f47-4cac-96de-b20418e45b1d';
  const next = scriptedPass({ passId: nextId });
  await next.run();
  const nextRequest = next.deps.attempt.mock.calls[0]?.[0];
  expect(nextRequest?.attemptId).toMatchObject({
    runId: nextId,
    requestOrdinal: 0,
    attemptNumber: 1,
  });
  expect(
    new URL(
      nextRequest?.request.url ?? 'https://fixture.example',
    ).searchParams.has('cursor'),
  ).toBe(false);
});

it('orders simultaneous scheduling limits and leaves the terminal reserve untouched', async () => {
  const settings: SettingsFor<'jobicy'> = {
    ...fixtureSettings,
    budgets: {
      ...fixtureSettings.budgets,
      maxFeedBodyBytes: 17,
      maxFeedBytes: 17,
      maxFeedAttempts: 1,
    },
  };
  const fixture = scriptedPass({ results: [response503], settings });
  const reserve = fixture.command.tryReserve.getMockImplementation();
  fixture.command.tryReserve.mockImplementation((bucket, bound) => {
    if (bucket === 'work' && fixture.deps.elapsedMs() === 415_000) {
      return null;
    }
    return reserve?.(bucket, bound) ?? null;
  });
  fixture.repository.commitAttemptReceipt.mockImplementation(({ receipt }) => {
    fixture.advance(415_000);
    return Promise.resolve({
      kind: 'committed',
      delta: {
        feedBytes: receipt.bytesRead,
        statusBytes: 0,
        retryNotBefore: receipt.retryNotBefore,
      },
    });
  });
  await fixture.run();
  expect(fixture.transport.start).toHaveBeenCalledTimes(1);
  expect(fixture.repository.reserveAttempt).toHaveBeenCalledTimes(1);
  const stops =
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes ?? [];
  const expected = ['time_cap', 'firestore_cap', 'attempt_cap', 'byte_cap'];
  expect(stops.filter((stop) => expected.includes(stop))).toEqual(expected);
  expect(fixture.command.held).toEqual(noCost);
});

it('admits permitted production ingestion targets and rejects blocked policies', async () => {
  const prodRuntime = loadRuntimeConfig({
    JOBSCOUT_ENV: 'production',
    JOBSCOUT_PROVIDER_MODE: 'live_integration',
    GOOGLE_CLOUD_PROJECT: 'job-scout-prod-eu',
    JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '25',
    JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '100000',
  });

  const prodSettings = resolveSourceSettings({
    runtime: prodRuntime,
    source: 'jobicy',
    settings: fixtureSettings,
    now: observedAt,
  });
  expect(prodSettings.blockReason).toBeNull();
  expect(prodSettings.policyState).toBe('allowed');
  expect(prodSettings.enabled).toBe(true);
  expect(prodSettings.mode).toBe('live_integration');
  expect(prodSettings.kind).not.toBe('blocked');
  expect(prodSettings.kind).not.toBe('unavailable');

  // Expired and blocked policies remain rejected in production
  const expiredProd = resolveSourceSettings({
    runtime: prodRuntime,
    source: 'jobicy',
    settings: {
      ...fixtureSettings,
      policy:
        fixtureSettings.policy === null
          ? null
          : { ...fixtureSettings.policy, validUntil: observedAt },
    },
    now: observedAt,
  });
  expect(expiredProd).toMatchObject({
    kind: 'blocked',
    policyState: 'expired',
    blockReason: 'policy_expired',
  });

  const blockedProd = resolveSourceSettings({
    runtime: prodRuntime,
    source: 'jobicy',
    settings: {
      ...fixtureSettings,
      policy:
        fixtureSettings.policy === null
          ? null
          : { ...fixtureSettings.policy, collect: 'blocked' },
    },
    now: observedAt,
  });
  expect(blockedProd).toMatchObject({
    kind: 'blocked',
    policyState: 'blocked',
    blockReason: 'policy_blocked',
  });

  // Production pass succeeds on a verified non-demo production target
  const prodFixture = scriptedPass({ results: [emptyPage] });
  const prodPass = await runIngestionPass(
    {
      mode: 'production',
      target: {
        environment: 'production',
        projectId: 'job-scout-prod-eu',
      },
      signal: prodFixture.controller.signal,
      settings: prodSettings,
    },
    prodFixture.deps,
  );
  expect(prodPass).toMatchObject({
    kind: 'completed',
    exitCode: 0,
    run: { result: 'success' },
  });
  expect(prodFixture.transport.start).toHaveBeenCalledTimes(1);

  // Rejects demo- project IDs in production mode with zero HTTP attempts
  const demoProjectFixture = scriptedPass({ results: [emptyPage] });
  const demoProjectResult = await runIngestionPass(
    {
      mode: 'production',
      target: {
        environment: 'production',
        projectId: 'demo-job-scout',
      },
      signal: demoProjectFixture.controller.signal,
      settings: prodSettings,
    },
    demoProjectFixture.deps,
  );
  expect(demoProjectResult).toEqual({
    kind: 'refused',
    reason: 'invalid_input',
    exitCode: 1,
  });
  expect(demoProjectFixture.transport.start).not.toHaveBeenCalled();

  // Rejects emulatorHost in production mode with zero HTTP attempts
  const emulatorHostFixture = scriptedPass({ results: [emptyPage] });
  const emulatorTarget = {
    environment: 'production',
    projectId: 'job-scout-prod-eu',
    emulatorHost: '127.0.0.1:8080',
  };
  const emulatorHostResult = await runIngestionPass(
    {
      mode: 'production',
      target: emulatorTarget,
      signal: emulatorHostFixture.controller.signal,
      settings: prodSettings,
    },
    emulatorHostFixture.deps,
  );
  expect(emulatorHostResult).toEqual({
    kind: 'refused',
    reason: 'invalid_input',
    exitCode: 1,
  });
  expect(emulatorHostFixture.transport.start).not.toHaveBeenCalled();

  // Expired policy in production mode makes zero HTTP attempts
  const expiredFixture = scriptedPass({ results: [emptyPage] });
  const expiredPass = await runIngestionPass(
    {
      mode: 'production',
      target: {
        environment: 'production',
        projectId: 'job-scout-prod-eu',
      },
      signal: expiredFixture.controller.signal,
      settings: expiredProd,
    },
    expiredFixture.deps,
  );
  expect(expiredPass.exitCode).not.toBe(0);
  expect(expiredFixture.transport.start).not.toHaveBeenCalled();

  // Existing offline and owner_first_test modes remain unchanged
  const offlineFixture = scriptedPass({ results: [emptyPage] });
  await expect(offlineFixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 0,
    run: { result: 'success' },
  });

  const ownerFirstTestFixture = scriptedPass({ results: [emptyPage] });
  const ownerFirstTestPass = await runIngestionPass(
    {
      mode: 'owner_first_test',
      target: {
        environment: 'test',
        emulatorHost: '127.0.0.1:8083',
        projectId: 'demo-job-scout-first-test',
      },
      signal: ownerFirstTestFixture.controller.signal,
      settings: ownerFirstTestFixture.input.settings,
    },
    ownerFirstTestFixture.deps,
  );
  expect(ownerFirstTestPass).toMatchObject({
    kind: 'completed',
    exitCode: 0,
    run: { result: 'success' },
  });
});
