import { expect, it } from 'vitest';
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
} from './test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
} from './test-fixtures/jobicy-feed/settings.ts';

const args = ['preview', '--source', 'jobicy'];

it('admits the second attempt with only the remaining feed bytes and time', async () => {
  const firstPage = fixturePageAttempt(
    feedEnvelope([fixtureVacancy], firstCursor),
  );
  const secondPage = fixturePageAttempt(feedEnvelope([]));
  const budgets = {
    ...fixtureSettings.budgets,
    feedElapsedMs: 5_000,
    maxFeedBodyBytes: firstPage.bytesRead,
    maxFeedBytes: firstPage.bytesRead + secondPage.bytesRead,
  };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve({ ...fixtureSettings, budgets }),
    results: [firstPage, secondPage],
  });
  let elapsedMs = 0;
  const exit = await runIngestionCli(args, {
    ...cli.deps,
    elapsedMs: () => elapsedMs,
    attempt: async (input) => {
      const result = await cli.attempt(input);
      elapsedMs += input.attemptId.requestOrdinal === 0 ? 3_000 : 1_500;
      return result;
    },
  });

  expect(exit).toBe(0);
  expect(cli.start).toHaveBeenCalledTimes(2);
  expect(cli.attempt.mock.calls[0]?.[0]).toMatchObject({
    deadlineMs: 4_000,
    maxBodyBytes: firstPage.bytesRead,
  });
  expect(cli.attempt.mock.calls[1]?.[0]).toMatchObject({
    deadlineMs: 5_000,
    maxBodyBytes: secondPage.bytesRead,
  });
});

it('does not start a physical GET when cancellation arrives during admission', async () => {
  const controller = new AbortController();
  const cli = recordFixtureCli({
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy], firstCursor))],
  });

  const exit = await runIngestionCli(args, {
    ...cli.deps,
    signal: controller.signal,
    attempt: (input) => {
      controller.abort();
      return cli.attempt(input);
    },
  });

  expect(exit).toBe(130);
  expect(cli.attempt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ signal: controller.signal }),
  );
  expect(cli.start).not.toHaveBeenCalled();
  expect(cli.output).toEqual([
    '{"admittedAttempts":1,"requests":1,"returnedItems":0,"validatedItems":0,"rejectedItems":0,"stopReason":"cancelled","outcome":"cancelled"}',
  ]);
});

it('closes an unused authorization callback after an attempt settles', async () => {
  const cli = recordFixtureCli({
    results: [
      {
        kind: 'not_dispatched',
        reason: 'address_blocked',
        bytesRead: 0,
        response: null,
      },
    ],
  });

  expect(await runIngestionCli(args, cli.deps)).toBe(1);

  const admission = await cli.attempt.mock.calls[0]?.[0].authorizeAndStart(
    cli.start,
  );
  expect(admission).toStrictEqual({
    started: false,
    reason: 'admission_refused',
  });
  expect(cli.start).not.toHaveBeenCalled();
  expect(cli.output.join('\n')).toContain('"stopReason":"address_blocked"');
});

it('counts a repeated payload with no recognizable IDs without reaccepting its items', async () => {
  const cli = recordFixtureCli({
    results: [
      fixturePageAttempt(feedEnvelope([null], firstCursor)),
      fixturePageAttempt(feedEnvelope([null], laterCursor)),
    ],
  });

  expect(await runIngestionCli(args, cli.deps)).toBe(1);
  expect(cli.start).toHaveBeenCalledTimes(2);
  expect(cli.output).toEqual([
    '{"admittedAttempts":2,"requests":2,"returnedItems":2,"validatedItems":0,"rejectedItems":1,"stopReason":"repeated_page","outcome":"failed"}',
  ]);
});

it('classifies a partial 503 by its stable stop code and omits response metadata', async () => {
  const cli = recordFixtureCli({
    results: [
      {
        kind: 'failed',
        reason: 'transport',
        bytesRead: 17,
        response: {
          status: 503,
          headersAt: observedAt,
          retryAfter: { kind: 'delay_seconds', seconds: 60 },
        },
      },
    ],
  });

  expect(await runIngestionCli(args, cli.deps)).toBe(1);
  expect(cli.start).toHaveBeenCalledTimes(1);
  expect(cli.output).toEqual([
    '{"admittedAttempts":1,"requests":1,"returnedItems":0,"validatedItems":0,"rejectedItems":0,"stopReason":"provider_unavailable","outcome":"failed"}',
  ]);
});
