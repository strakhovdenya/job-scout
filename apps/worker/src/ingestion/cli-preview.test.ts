import { attemptIdSchema } from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { runIngestionCli } from './cli.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from './test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
  laterCursor,
  mixedSiblingsEnvelope,
  overDeliveredEnvelope,
} from './test-fixtures/jobicy-feed/envelopes.ts';
import { expectFeedRequest } from './test-fixtures/jobicy-feed/requests.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';

const previewArgs = ['preview', '--source', 'jobicy'];

const countLabels = {
  attempts:
    'admitted[ _-]*attempts|attempts[ _-]*admitted|feed[ _-]*attempts|attempts',
  requests: '(?:logical[ _-]*|feed[ _-]*)?requests',
  returned:
    'records[ _-]*returned|returned(?:[ _-]*items)?|items[ _-]*returned',
  validated:
    'validated[ _-]*feed[ _-]*observations|validated(?:[ _-]*items)?|items[ _-]*validated',
  rejected: 'invalid[ _-]*items|rejected(?:[ _-]*items)?|items[ _-]*rejected',
};

const expectCount = (
  output: string,
  counter: keyof typeof countLabels,
  count: number,
) => {
  expect(output).toMatch(
    new RegExp(
      `(?:^|[^a-z])(?:${countLabels[counter]})"?\\s*[:=]?\\s*${count}(?![\\d.])`,
      'i',
    ),
  );
};

it('uses distinct one-attempt admissions for pages and stops on terminal responses', async () => {
  const cli = recordFixtureCli({
    results: [
      fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor)),
      {
        kind: 'http_error',
        response: { status: 400, headersAt: observedAt, retryAfter: null },
        bytesRead: 31,
      },
    ],
  });

  expect(await runIngestionCli(previewArgs, cli.deps)).not.toBe(0);
  expect(cli.attempt).toHaveBeenCalledTimes(2);
  expect(cli.start).toHaveBeenCalledTimes(2);
  const [first, second] = cli.attempt.mock.calls.map(([input]) => input);
  expectFeedRequest(first?.request, null);
  expectFeedRequest(second?.request, firstCursor);
  for (const input of [first, second]) {
    expect(attemptIdSchema.safeParse(input?.attemptId).success).toBe(true);
    expect(input).toMatchObject({
      attemptId: { runId, source: 'jobicy', phase: 'feed', attemptNumber: 1 },
      maxBodyBytes: fixtureSettings.budgets.maxFeedBodyBytes,
      deadlineMs: fixtureSettings.budgets.attemptTimeoutMs,
    });
  }
  expect(first?.attemptId.requestOrdinal).not.toBe(
    second?.attemptId.requestOrdinal,
  );
  const output = cli.output.join('\n');
  expectCount(output, 'attempts', 2);
  expectCount(output, 'requests', 2);
  expectCount(output, 'returned', 1);
  expectCount(output, 'validated', 1);
  expectCount(output, 'rejected', 0);
  expect(output).toMatch(
    /cursor|\b400\b|bad[ _-]*request|http[ _-]*error|terminal/i,
  );
  expect(output).not.toContain(firstCursor);
  expect(output).not.toContain(fixtureVacancy.jobTitle);
  expect(output).not.toContain(fixtureVacancy.url);
});

it('makes one admitted attempt for valid empty exhaustion', async () => {
  const cli = recordFixtureCli({
    results: [fixturePageAttempt(feedEnvelope([]))],
  });

  expect(await runIngestionCli(previewArgs, cli.deps)).toBe(0);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expect(cli.start).toHaveBeenCalledTimes(1);
  const output = cli.output.join('\n');
  expectCount(output, 'attempts', 1);
  expectCount(output, 'requests', 1);
  expectCount(output, 'returned', 0);
  expectCount(output, 'validated', 0);
  expectCount(output, 'rejected', 0);
  expect(output).toMatch(/exhausted|exhaustion/i);
});

it('advances from an empty page to valid siblings and reports separate safe counts', async () => {
  const cli = recordFixtureCli({
    results: [
      fixturePageAttempt(feedEnvelope([], firstCursor)),
      fixturePageAttempt(mixedSiblingsEnvelope),
    ],
  });

  await runIngestionCli(previewArgs, cli.deps);

  expect(cli.attempt).toHaveBeenCalledTimes(2);
  expectFeedRequest(cli.attempt.mock.calls[0]?.[0].request, null);
  expectFeedRequest(cli.attempt.mock.calls[1]?.[0].request, firstCursor);
  const output = cli.output.join('\n');
  expectCount(output, 'attempts', 2);
  expectCount(output, 'requests', 2);
  expectCount(output, 'returned', 5);
  expectCount(output, 'validated', 2);
  expectCount(output, 'rejected', 3);
  expect(output).not.toContain('apply@synthetic.example');
});

it('charges the decoded over-delivered page once without validating its items', async () => {
  const cli = recordFixtureCli({
    results: [fixturePageAttempt(overDeliveredEnvelope)],
  });

  expect(await runIngestionCli(previewArgs, cli.deps)).not.toBe(0);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expect(cli.start).toHaveBeenCalledTimes(1);
  const output = cli.output.join('\n');
  expectCount(output, 'attempts', 1);
  expectCount(output, 'requests', 1);
  expectCount(output, 'returned', 51);
  expectCount(output, 'validated', 0);
  expect(output).toContain('over_delivery');
  expect(output).not.toContain(firstCursor);
});

it.each([
  {
    name: 'a repeated cursor on an empty page',
    first: feedEnvelope([], firstCursor),
    second: feedEnvelope([], firstCursor),
    returned: 0,
    stop: /repeat[ _-]*(?:ed[ _-]*)?cursor|cursor[ _-]*loop/i,
  },
  {
    name: 'a repeated cursor on a different nonempty page',
    first: feedEnvelope([fixtureVacancy], firstCursor),
    second: feedEnvelope([{ ...fixtureVacancy, id: 18 }], firstCursor),
    returned: 2,
    stop: /repeat[ _-]*(?:ed[ _-]*)?cursor|cursor[ _-]*loop/i,
  },
  {
    name: 'a repeated payload with an advancing cursor',
    first: feedEnvelope([fixtureVacancy], firstCursor),
    second: feedEnvelope([fixtureVacancy], laterCursor),
    returned: 2,
    stop: /repeat[ _-]*(?:ed[ _-]*)?(?:page|payload)/i,
  },
  {
    name: 'the same recognized IDs in different order',
    first: feedEnvelope(
      [fixtureVacancy, { ...fixtureVacancy, id: 18 }],
      firstCursor,
    ),
    second: feedEnvelope(
      [{ ...fixtureVacancy, id: 18 }, fixtureVacancy],
      laterCursor,
    ),
    returned: 4,
    stop: /repeat[ _-]*(?:ed[ _-]*)?(?:page|payload)/i,
  },
])(
  'accounts once and stops for $name',
  async ({ first, second, returned, stop }) => {
    const cli = recordFixtureCli({
      results: [fixturePageAttempt(first), fixturePageAttempt(second)],
    });

    await runIngestionCli(previewArgs, cli.deps);

    expect(cli.attempt).toHaveBeenCalledTimes(2);
    expectFeedRequest(cli.attempt.mock.calls[1]?.[0].request, firstCursor);
    const output = cli.output.join('\n');
    expectCount(output, 'requests', 2);
    expectCount(output, 'returned', returned);
    expect(output).toMatch(stop);
    expect(output).not.toContain(laterCursor);
  },
);

it('stops at the page cap when empty continuations keep advancing', async () => {
  const cli = recordFixtureCli({
    results: [
      fixturePageAttempt(feedEnvelope([], firstCursor)),
      fixturePageAttempt(feedEnvelope([], laterCursor)),
    ],
  });

  await runIngestionCli(previewArgs, cli.deps);

  expect(cli.attempt).toHaveBeenCalledTimes(2);
  expectFeedRequest(cli.attempt.mock.calls[1]?.[0].request, firstCursor);
  const output = cli.output.join('\n');
  expectCount(output, 'returned', 0);
  expect(output).toMatch(/page[ _-]*(?:cap|limit)/i);
  expect(output).not.toContain(laterCursor);
});

it('does not request a continuation once the remaining item allowance reaches zero', async () => {
  const settings = {
    ...fixtureSettings,
    budgets: { ...fixtureSettings.budgets, maxRecords: 1 },
  };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve(settings),
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor))],
  });

  await runIngestionCli(previewArgs, cli.deps);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expectFeedRequest(cli.attempt.mock.calls[0]?.[0].request, null);
  const output = cli.output.join('\n');
  expectCount(output, 'returned', 1);
  expectCount(output, 'validated', 1);
  expect(output).toMatch(/(?:item|record)[ _-]*(?:cap|limit)/i);
});

it('stops before the next request at the feed deadline', async () => {
  const cli = recordFixtureCli({
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor))],
  });
  const deps = {
    ...cli.deps,
    elapsedMs: () => (cli.attempt.mock.calls.length === 0 ? 0 : 30_000),
  };

  await runIngestionCli(previewArgs, deps);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expect(cli.output.join('\n')).toMatch(/time[ _-]*(?:cap|limit)|deadline/i);
});

it('stops before another page at the lower feed attempt cap', async () => {
  const budgets = { ...fixtureSettings.budgets, maxFeedAttempts: 1 };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve({ ...fixtureSettings, budgets }),
    results: [fixturePageAttempt(feedEnvelope([], firstCursor))],
  });

  await runIngestionCli(previewArgs, cli.deps);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expect(cli.start).toHaveBeenCalledTimes(1);
  const output = cli.output.join('\n');
  expectCount(output, 'returned', 0);
  expect(output).toMatch(/attempt[ _-]*(?:cap|limit)/i);
});

it('stops before another request when the first response uses the remaining feed bytes', async () => {
  const page = fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor));
  const budgets = {
    ...fixtureSettings.budgets,
    maxFeedBodyBytes: page.bytesRead,
    maxFeedBytes: page.bytesRead,
  };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve({ ...fixtureSettings, budgets }),
    results: [page],
  });

  await runIngestionCli(previewArgs, cli.deps);

  expect(cli.attempt).toHaveBeenCalledTimes(1);
  expect(cli.attempt.mock.calls[0]?.[0].maxBodyBytes).toBe(page.bytesRead);
  const output = cli.output.join('\n');
  expectCount(output, 'returned', 1);
  expect(output).toMatch(/byte[ _-]*(?:cap|limit)/i);
});

it('surfaces the first retryable partial 503 without waiting or retrying', async () => {
  const cli = recordFixtureCli({
    results: [
      {
        kind: 'failed',
        reason: 'transport',
        response: {
          status: 503,
          headersAt: observedAt,
          retryAfter: { kind: 'delay_seconds', seconds: 20 },
        },
        bytesRead: 13,
      },
    ],
  });
  vi.useFakeTimers();
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  try {
    const exit = runIngestionCli(previewArgs, cli.deps);
    await vi.runAllTimersAsync();
    expect(await exit).not.toBe(0);

    expect(schedule).not.toHaveBeenCalled();
    expect(cli.attempt).toHaveBeenCalledTimes(1);
    expect(cli.start).toHaveBeenCalledTimes(1);
    const output = cli.output.join('\n');
    expectCount(output, 'attempts', 1);
    expectCount(output, 'requests', 1);
    expectCount(output, 'returned', 0);
    expectCount(output, 'validated', 0);
    expect(output).toMatch(/\b503\b|transport|retryable|unavailable/i);
  } finally {
    schedule.mockRestore();
    vi.useRealTimers();
  }
});

it('starts a later preview at the first page after a cursor failure', async () => {
  const cli = recordFixtureCli({
    results: [
      fixturePageAttempt(feedEnvelope([], firstCursor)),
      {
        kind: 'http_error',
        response: { status: 400, headersAt: observedAt, retryAfter: null },
        bytesRead: 29,
      },
      fixturePageAttempt(feedEnvelope([])),
    ],
  });

  expect(await runIngestionCli(previewArgs, cli.deps)).not.toBe(0);
  expect(await runIngestionCli(previewArgs, cli.deps)).toBe(0);

  expect(cli.attempt).toHaveBeenCalledTimes(3);
  expectFeedRequest(cli.attempt.mock.calls[1]?.[0].request, firstCursor);
  expectFeedRequest(cli.attempt.mock.calls[2]?.[0].request, null);
});
