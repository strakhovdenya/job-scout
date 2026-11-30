import type { IngestionRun, VacancyObservation } from '@job-scout/core';
import type { IngestionRepository, Lease } from '@job-scout/firestore';
import { expect, it, vi } from 'vitest';
import { resolveSourceSettings } from './config.ts';
import type { AttemptResult } from './http-contracts.ts';
import { runIngestionPass, type RunIngestionDeps } from './run.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from './test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
  invalidEnvelopeBody,
  overDeliveredEnvelope,
} from './test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';
import { noCost, trackedCommand } from './test-fixtures/jobicy-run/command.ts';
import {
  runFixtureEnvironment,
  withRunFixture,
} from './test-fixtures/jobicy-run/fixture-runtime.ts';

const lease: Lease = {
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  generation: 0,
  token: '530735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2026-11-30T10:08:00.000Z',
};

function passFixture({
  response = fixturePageAttempt(feedEnvelope([fixtureVacancy])),
  feedElapsedMs = 6_000,
  maxElapsedMs = 12_000,
}: {
  response?: AttemptResult;
  feedElapsedMs?: number;
  maxElapsedMs?: number;
} = {}) {
  const command = trackedCommand(420_000);
  const transport = recordFixtureCli({ results: [response] });
  const controller = new AbortController();
  const clock = { elapsedMs: 0 };
  const confirmed: VacancyObservation[] = [];
  const now = () =>
    new Date(Date.parse(observedAt) + clock.elapsedMs).toISOString();
  const settings = withRunFixture(runFixtureEnvironment, (runtime) =>
    resolveSourceSettings({
      runtime,
      source: 'jobicy',
      settings: {
        ...fixtureSettings,
        budgets: { ...fixtureSettings.budgets, feedElapsedMs, maxElapsedMs },
      },
      now: now(),
    }),
  );
  let admitted: IngestionRun | undefined;
  const repository = {
    acquireLease: () => Promise.resolve({ ok: true, lease }),
    startRun: (_lease, run) => {
      admitted = run;
      return Promise.resolve({ kind: 'started', run });
    },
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
    commitAttemptReceipt: vi.fn<IngestionRepository['commitAttemptReceipt']>(
      ({ receipt }) =>
        Promise.resolve({
          kind: 'committed',
          delta: {
            feedBytes: receipt.bytesRead,
            statusBytes: 0,
            retryNotBefore: null,
          },
        }),
    ),
    commitObservations: vi.fn<IngestionRepository['commitObservations']>(
      ({ fetchedDelta, observations }) => {
        confirmed.push(...observations);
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
    ),
    finishRun: vi.fn<IngestionRepository['finishRun']>(
      (_lease, _id, conclusion) => {
        if (admitted === undefined) {
          throw new Error('Run was not admitted');
        }
        const reserve = command.tryReserve('finalization', {
          reads: 64,
          writes: 16,
          deletes: 0,
        });
        if (reserve === null) {
          throw new Error('Finalization reserve was spent');
        }
        reserve.releaseUnused();
        let result: IngestionRun['result'] = 'partial';
        if (conclusion.kind === 'cancel') {
          result = 'cancelled';
        } else if (conclusion.sources[0]?.collection.outcome === 'success') {
          result = 'success';
        }
        return Promise.resolve({ ...admitted, result, endedAt: now() });
      },
    ),
    resumeCollection: vi.fn<IngestionRepository['resumeCollection']>(),
    listRuns: vi.fn<IngestionRepository['listRuns']>(),
  } satisfies IngestionRepository;
  const transportAttempt = transport.attempt;
  const deps = {
    repository,
    command,
    now,
    elapsedMs: () => clock.elapsedMs,
    createRunId: () => runId,
    async attempt(input) {
      expect(input.deadlineMs).toBe(4_000);
      const reply = await transportAttempt(input);
      clock.elapsedMs = 100;
      return reply;
    },
    sleep: vi.fn<RunIngestionDeps['sleep']>(),
    jitterMs: () => 0,
    runDueMaintenance: vi
      .fn<RunIngestionDeps['runDueMaintenance']>()
      .mockResolvedValue({ kind: 'ready' }),
  } satisfies RunIngestionDeps;
  return {
    response,
    repository,
    clock,
    controller,
    command,
    confirmed,
    transport,
    deps,
    run: () =>
      runIngestionPass(
        {
          mode: 'offline',
          target: {
            environment: 'test',
            emulatorHost: '127.0.0.1:8080',
            projectId: 'demo-job-scout-test',
          },
          settings,
          signal: controller.signal,
        },
        deps,
      ),
  };
}

type PassFixture = ReturnType<typeof passFixture>;

function finishReceiptAt(fixture: PassFixture, elapsedMs: number): void {
  const persist =
    fixture.repository.commitAttemptReceipt.getMockImplementation();
  if (persist === undefined) {
    throw new Error('Missing receipt persistence fixture');
  }
  fixture.repository.commitAttemptReceipt.mockImplementationOnce(
    async (input) => {
      expect(fixture.clock.elapsedMs).toBe(100);
      const result = await persist(input);
      fixture.clock.elapsedMs = elapsedMs;
      return result;
    },
  );
}

it.each([
  { phase: 'feed', maxElapsedMs: 12_000, receiptAtMs: 5_999, code: 0 },
  { phase: 'feed', maxElapsedMs: 12_000, receiptAtMs: 6_000, code: 2 },
  {
    phase: 'source and feed',
    maxElapsedMs: 6_000,
    receiptAtMs: 5_999,
    code: 0,
  },
  {
    phase: 'source and feed',
    maxElapsedMs: 6_000,
    receiptAtMs: 6_000,
    code: 2,
  },
])(
  'applies the $phase deadline after confirmed receipt at $receiptAtMs ms',
  async ({ maxElapsedMs, receiptAtMs, code }) => {
    const fixture = passFixture({ maxElapsedMs });
    finishReceiptAt(fixture, receiptAtMs);
    await expect(fixture.run()).resolves.toMatchObject({
      kind: 'completed',
      exitCode: code,
    });
    expect(fixture.transport.start).toHaveBeenCalledOnce();
    expect(fixture.repository.commitAttemptReceipt).toHaveBeenCalledOnce();
    expect(
      fixture.repository.commitAttemptReceipt.mock.calls[0]?.[0].receipt,
    ).toMatchObject({
      outcome: 'json_body',
      bytesRead: fixture.response.bytesRead,
    });
    const fetched = fixture.repository.commitObservations.mock.calls[0]?.[0];
    expect(fetched?.observations).toEqual([]);
    expect(fetched?.fetchedDelta.recordsReturned).toBe(1);
    if (code === 2) {
      expect(fetched?.fetchedDelta.validatedFeedObservations).toBe(0);
      expect(fixture.confirmed).toEqual([]);
      expect(
        fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
      ).toEqual(['time_cap']);
    } else {
      expect(fixture.confirmed).toHaveLength(1);
    }
    expect(fixture.command.held).toEqual(noCost);
  },
);

it.each([
  { records: 1, nextCursor: null },
  { records: 21, nextCursor: firstCursor },
])(
  'preserves a confirmed batch when time expires with $records returned records',
  async ({ records, nextCursor }) => {
    const jobs = Array.from({ length: records }, (_, index) => ({
      ...fixtureVacancy,
      id: index + 1,
    }));
    const fixture = passFixture({
      response: fixturePageAttempt(feedEnvelope(jobs, nextCursor)),
    });
    const persist =
      fixture.repository.commitObservations.getMockImplementation();
    if (persist === undefined) {
      throw new Error('Missing observations persistence fixture');
    }
    fixture.repository.commitObservations.mockImplementation(async (input) => {
      const result = await persist(input);
      if (input.observations.length > 0) {
        fixture.clock.elapsedMs = 6_000;
      }
      return result;
    });
    await expect(fixture.run()).resolves.toMatchObject({
      kind: 'completed',
      exitCode: 2,
    });
    expect(fixture.confirmed).toHaveLength(Math.min(records, 20));
    expect(fixture.repository.commitObservations).toHaveBeenCalledTimes(2);
    expect(
      fixture.repository.commitObservations.mock.calls[0]?.[0].fetchedDelta
        .recordsReturned,
    ).toBe(records);
    expect(fixture.transport.start).toHaveBeenCalledOnce();
    expect(
      fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
    ).toEqual(['time_cap']);
  },
);

it('checks the clock again after the final maintenance boundary', async () => {
  const fixture = passFixture();
  fixture.deps.runDueMaintenance.mockResolvedValueOnce({ kind: 'ready' });
  fixture.deps.runDueMaintenance.mockImplementationOnce(() => {
    fixture.clock.elapsedMs = 6_000;
    return Promise.resolve({ kind: 'ready' });
  });
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 2,
  });
  expect(fixture.confirmed).toHaveLength(1);
  expect(fixture.transport.start).toHaveBeenCalledOnce();
});

it('prioritizes the phase deadline when fetched counts cannot be committed', async () => {
  const fixture = passFixture();
  finishReceiptAt(fixture, 6_000);
  fixture.repository.commitObservations.mockResolvedValueOnce({
    kind: 'refused',
    reason: 'firestore_cap',
  });
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 2,
  });
  expect(
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
  ).toEqual(['time_cap', 'firestore_cap']);
  expect(fixture.confirmed).toEqual([]);
  expect(fixture.command.held).toEqual(noCost);
});

it('preserves uncertainty when the fetched count write is unconfirmed', async () => {
  const fixture = passFixture();
  finishReceiptAt(fixture, 6_000);
  fixture.repository.commitObservations.mockResolvedValueOnce({
    kind: 'uncertain',
    reason: 'commit_uncertain',
  });
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'uncertain',
    reason: 'commit_uncertain',
  });
  expect(fixture.repository.finishRun).not.toHaveBeenCalled();
  expect(fixture.transport.start).toHaveBeenCalledOnce();
});

it('does not invent returned counts from an undecodable response after expiry', async () => {
  const fixture = passFixture({
    response: {
      kind: 'json_body',
      response: { status: 200, headersAt: observedAt, retryAfter: null },
      body: invalidEnvelopeBody,
      bytesRead: invalidEnvelopeBody.length,
    },
  });
  finishReceiptAt(fixture, 6_000);
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 2,
  });
  expect(fixture.repository.commitObservations).not.toHaveBeenCalled();
  expect(
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes[0],
  ).toBe('time_cap');
});

it('retains the known returned count from an over-delivered page after expiry', async () => {
  const fixture = passFixture({
    response: fixturePageAttempt(overDeliveredEnvelope),
  });
  finishReceiptAt(fixture, 6_000);
  await expect(fixture.run()).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 2,
  });
  expect(fixture.repository.commitObservations).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      observations: [],
      fetchedDelta: {
        pages: 0,
        recordsReturned: 51,
        validatedFeedObservations: 0,
        invalidItems: 0,
        repeatItems: 0,
      },
    }),
  );
  expect(
    fixture.repository.finishRun.mock.calls[0]?.[2].sources[0]?.stopCodes,
  ).toEqual(['time_cap', 'over_delivery']);
});

it('keeps a confirmed access block ahead of deadline and accounting limits', async () => {
  const fixture = passFixture({
    response: fixturePageAttempt({
      ...feedEnvelope([fixtureVacancy]),
      total_request_cost: 1,
    }),
  });
  finishReceiptAt(fixture, 6_000);
  fixture.repository.commitObservations.mockResolvedValueOnce({
    kind: 'refused',
    reason: 'firestore_cap',
  });
  await fixture.run();
  const conclusion = fixture.repository.finishRun.mock.calls[0]?.[2].sources[0];
  expect(conclusion).toMatchObject({
    collection: { outcome: 'failed', errorClass: 'access' },
    stopCodes: ['access_denied', 'time_cap', 'firestore_cap'],
  });
});
