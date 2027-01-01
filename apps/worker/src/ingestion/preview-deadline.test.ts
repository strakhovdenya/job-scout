import { expect, it, vi } from 'vitest';
import { runIngestionCli } from './cli.ts';
import * as vacancy from './sources/jobicy/jobicy-vacancy.ts';
import * as wire from './sources/jobicy/jobicy-wire.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from './test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  fixtureVacancy,
} from './test-fixtures/jobicy-feed/envelopes.ts';
import { fixtureSettings } from './test-fixtures/jobicy-feed/settings.ts';

const args = ['preview', '--source', 'jobicy'];

function readSummary(output: string[]): unknown {
  expect(output).toHaveLength(1);
  return JSON.parse(output.join('\n'));
}

it.each([
  {
    feedElapsedMs: 30_000,
    settledAtMs: 3_999,
    deadlineMs: 4_000,
    stopReason: 'exhausted',
    outcome: 'success',
    exitCode: 0,
    returnedItems: 1,
  },
  {
    feedElapsedMs: 30_000,
    settledAtMs: 4_000,
    deadlineMs: 4_000,
    stopReason: 'timeout',
    outcome: 'failed',
    exitCode: 1,
    returnedItems: 0,
  },
  {
    feedElapsedMs: 30_000,
    settledAtMs: 4_001,
    deadlineMs: 4_000,
    stopReason: 'timeout',
    outcome: 'failed',
    exitCode: 1,
    returnedItems: 0,
  },
  {
    feedElapsedMs: 3_500,
    settledAtMs: 3_500,
    deadlineMs: 3_500,
    stopReason: 'time_cap',
    outcome: 'bounded',
    exitCode: 2,
    returnedItems: 0,
  },
])(
  'reports $stopReason when the attempt settles at $settledAtMs ms with deadline $deadlineMs ms',
  async ({
    feedElapsedMs,
    settledAtMs,
    deadlineMs,
    stopReason,
    outcome,
    exitCode,
    returnedItems,
  }) => {
    const budgets = { ...fixtureSettings.budgets, feedElapsedMs };
    const cli = recordFixtureCli({
      readSourceSettings: () =>
        Promise.resolve({ ...fixtureSettings, budgets }),
      results: [fixturePageAttempt(feedEnvelope([fixtureVacancy]))],
    });
    let elapsedMs = 0;
    const exit = await runIngestionCli(args, {
      ...cli.deps,
      elapsedMs: () => elapsedMs,
      attempt: async (input) => {
        const result = await cli.attempt(input);
        elapsedMs = settledAtMs;
        return result;
      },
    });

    expect(exit).toBe(exitCode);
    expect(cli.attempt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deadlineMs }),
    );
    expect(cli.start).toHaveBeenCalledTimes(1);
    expect(readSummary(cli.output)).toStrictEqual({
      admittedAttempts: 1,
      requests: 1,
      returnedItems,
      validatedItems: returnedItems,
      rejectedItems: 0,
      stopReason,
      outcome,
    });
  },
);

it.each([
  {
    name: 'feed',
    settingsReadyMs: 0,
    expiresAtMs: 5_000,
    cancelled: false,
    stopReason: 'time_cap',
    outcome: 'bounded',
    exitCode: 2,
  },
  {
    name: 'command',
    settingsReadyMs: 417_000,
    expiresAtMs: 420_000,
    cancelled: false,
    stopReason: 'time_cap',
    outcome: 'bounded',
    exitCode: 2,
  },
  {
    name: 'feed with simultaneous cancellation',
    settingsReadyMs: 0,
    expiresAtMs: 5_000,
    cancelled: true,
    stopReason: 'cancelled',
    outcome: 'cancelled',
    exitCode: 130,
  },
])(
  'accounts completed item processing when the final page reaches the $name deadline',
  async ({
    settingsReadyMs,
    expiresAtMs,
    cancelled,
    stopReason,
    outcome,
    exitCode,
  }) => {
    let elapsedMs = 0;
    const controller = new AbortController();
    const budgets = { ...fixtureSettings.budgets, feedElapsedMs: 5_000 };
    const cli = recordFixtureCli({
      readSourceSettings: () => {
        elapsedMs = settingsReadyMs;
        return Promise.resolve({ ...fixtureSettings, budgets });
      },
      results: [fixturePageAttempt(feedEnvelope([fixtureVacancy]))],
    });
    const normalizeVacancy = vacancy.normalizeJobicyVacancy;
    using normalize = vi
      .spyOn(vacancy, 'normalizeJobicyVacancy')
      .mockImplementation((job, context) => {
        const result = normalizeVacancy(job, context);
        elapsedMs = expiresAtMs;
        if (cancelled) {
          controller.abort();
        }
        return result;
      });

    const exit = await runIngestionCli(args, {
      ...cli.deps,
      signal: controller.signal,
      elapsedMs: () => elapsedMs,
      attempt: async (input) => {
        const result = await cli.attempt(input);
        elapsedMs += 1_000;
        return result;
      },
    });

    expect(exit).toBe(exitCode);
    expect(cli.attempt).toHaveBeenCalledTimes(1);
    expect(cli.start).toHaveBeenCalledTimes(1);
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(readSummary(cli.output)).toStrictEqual({
      admittedAttempts: 1,
      requests: 1,
      returnedItems: 1,
      validatedItems: 1,
      rejectedItems: 0,
      stopReason,
      outcome,
    });
  },
);

it.each([
  {
    jobs: [fixtureVacancy],
    stopReason: 'time_cap',
    outcome: 'bounded',
    exitCode: 2,
  },
  {
    jobs: [fixtureVacancy, null],
    stopReason: 'over_delivery',
    outcome: 'failed',
    exitCode: 1,
  },
])(
  'keeps the known count and reports $stopReason when decoding reaches the feed deadline',
  async ({ jobs, stopReason, outcome, exitCode }) => {
    const budgets = {
      ...fixtureSettings.budgets,
      feedElapsedMs: 5_000,
      maxRecords: 1,
    };
    const cli = recordFixtureCli({
      readSourceSettings: () =>
        Promise.resolve({ ...fixtureSettings, budgets }),
      results: [fixturePageAttempt(feedEnvelope(jobs))],
    });
    let elapsedMs = 0;
    const decodePage = wire.decodeJobicyPage;
    using _decode = vi
      .spyOn(wire, 'decodeJobicyPage')
      .mockImplementation((...input) => {
        const result = decodePage(...input);
        elapsedMs = 5_000;
        return result;
      });
    using normalize = vi.spyOn(vacancy, 'normalizeJobicyVacancy');

    const exit = await runIngestionCli(args, {
      ...cli.deps,
      elapsedMs: () => elapsedMs,
    });

    expect(exit).toBe(exitCode);
    expect(cli.attempt).toHaveBeenCalledTimes(1);
    expect(cli.start).toHaveBeenCalledTimes(1);
    expect(normalize).not.toHaveBeenCalled();
    expect(readSummary(cli.output)).toStrictEqual({
      admittedAttempts: 1,
      requests: 1,
      returnedItems: jobs.length,
      validatedItems: 0,
      rejectedItems: 0,
      stopReason,
      outcome,
    });
  },
);
