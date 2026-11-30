import {
  createFirestore,
  createIngestionCommand,
  createIngestionRepository,
  resetEmulatorDatabase,
} from '@job-scout/firestore';
import { expect, it } from 'vitest';
import { resolveSourceSettings, type SettingsFor } from './config.ts';
import { runIngestionPass } from './run.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from './test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
} from './test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';
import { withRunFixture } from './test-fixtures/jobicy-run/fixture-runtime.ts';

async function withDataset(
  exercise: (fixture: ReturnType<typeof openDataset>) => Promise<void>,
): Promise<void> {
  await withRunFixture(process.env, async (runtime) => {
    const fixture = openDataset(runtime);
    try {
      await resetEmulatorDatabase(runtime);
      await exercise(fixture);
    } finally {
      try {
        await resetEmulatorDatabase(runtime);
      } finally {
        await fixture.close();
      }
    }
  });
}

function openDataset(
  runtime: Parameters<typeof resolveSourceSettings>[0]['runtime'],
) {
  const db = createFirestore(runtime);
  const verifier = createFirestore(runtime);
  async function pass({
    id,
    pages,
    settings = fixtureSettings,
    receiptAtMs,
  }: {
    id: string;
    pages: readonly ReturnType<typeof feedEnvelope>[];
    settings?: SettingsFor<'jobicy'>;
    receiptAtMs?: number;
  }) {
    const transport = recordFixtureCli({
      results: pages.map(fixturePageAttempt),
    });
    const clock = { elapsedMs: 0 };
    const elapsedMs = () => clock.elapsedMs;
    const now = () =>
      new Date(Date.parse(observedAt) + elapsedMs()).toISOString();
    const command = createIngestionCommand(420_000, true);
    const repository = createIngestionRepository(db, {
      now,
      elapsedMs,
      command,
      createDatasetId: () => '3173e788-c529-4027-84c6-b3957b8651fb',
    });
    if (receiptAtMs !== undefined) {
      const persist = repository.commitAttemptReceipt.bind(repository);
      repository.commitAttemptReceipt = async (input) => {
        const result = await persist(input);
        expect(result.kind).toBe('committed');
        const stored = await verifier.doc(`ingestionRuns/${id}`).get();
        expect(stored.get('progress')).toMatchObject([
          {
            lastStep: {
              operation: 'commit_attempt_receipt',
              receipt: input.receipt,
            },
          },
        ]);
        clock.elapsedMs = receiptAtMs;
        return result;
      };
    }
    const result = await runIngestionPass(
      {
        mode: 'offline',
        target: {
          environment: 'test',
          emulatorHost: '127.0.0.1:8080',
          projectId: 'demo-job-scout-test',
        },
        signal: new AbortController().signal,
        settings: resolveSourceSettings({
          runtime,
          source: 'jobicy',
          settings,
          now: now(),
        }),
      },
      {
        repository,
        command,
        now,
        elapsedMs,
        createRunId: () => id,
        attempt: transport.attempt,
        sleep(delayMs) {
          clock.elapsedMs += delayMs;
          return Promise.resolve();
        },
        jitterMs: () => 0,
        runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
      },
    );
    return { result, start: transport.start };
  }
  return {
    pass,
    verifier,
    close: () => Promise.all([db.terminate(), verifier.terminate()]),
  };
}

const nextRun = '6e35a436-b8a7-4c9c-a6f5-21cf501f1068';
const loweredRun = '6e35a436-b8a7-4c9c-a6f5-21cf501f1069';
const lowered: SettingsFor<'jobicy'> = {
  ...fixtureSettings,
  budgets: {
    ...fixtureSettings.budgets,
    maxRetainedRecords: 100,
    maxStatusAttempts: 2,
    maxAttempts: 6,
  },
};

it.each([
  {
    retained: 99,
    starts: 1,
    newRecords: 1,
    modifiedRecords: 1,
    remaining: 100,
  },
  {
    retained: 100,
    starts: 1,
    newRecords: 0,
    modifiedRecords: 1,
    remaining: 100,
  },
  {
    retained: 101,
    starts: 0,
    newRecords: 0,
    modifiedRecords: 0,
    remaining: 101,
  },
])(
  'admits $starts GETs with $retained retained vacancies and approved capacity 100',
  async ({ retained, starts, newRecords, modifiedRecords, remaining }) => {
    await withDataset(async ({ pass, verifier }) => {
      const jobs = Array.from({ length: retained }, (_, index) => ({
        ...fixtureVacancy,
        id: index + 1,
      }));
      const initial = await pass({
        id: runId,
        pages: [
          feedEnvelope(jobs.slice(0, 50), firstCursor),
          feedEnvelope(jobs.slice(50, 100)),
        ],
      });
      expect(initial.result).toMatchObject({ kind: 'completed', exitCode: 0 });
      if (retained > 100) {
        const more = await pass({
          id: nextRun,
          pages: [feedEnvelope(jobs.slice(100))],
        });
        expect(more.result).toMatchObject({ kind: 'completed', exitCode: 0 });
      }

      const vacancies = verifier.collection('ingestionVacancies');
      expect((await vacancies.get()).size).toBe(retained);
      const loweredPass = await pass({
        id: loweredRun,
        settings: lowered,
        pages: [
          feedEnvelope([
            { ...fixtureVacancy, jobTitle: 'Updated Platform Engineer' },
            { ...fixtureVacancy, id: 501 },
          ]),
        ],
      });
      expect(loweredPass.start).toHaveBeenCalledTimes(starts);
      expect(loweredPass.result).toMatchObject({
        kind: 'completed',
        run: {
          sources: [
            {
              feedAttempts: starts,
              newRecords,
              modifiedRecords,
              pendingStatusCount: remaining,
            },
          ],
        },
      });
      if (starts === 0) {
        expect(loweredPass.result).toMatchObject({
          exitCode: 2,
          run: { sources: [{ stopCodes: ['invalid_settings'] }] },
        });
      }
      if (retained === 100) {
        expect(loweredPass.result).toMatchObject({
          exitCode: 2,
          run: { sources: [{ stopCodes: ['capacity'], deferredFeedCount: 1 }] },
        });
      }
      expect((await vacancies.get()).size).toBe(remaining);
      expect(
        (await verifier.doc('ingestionSources/jobicy').get()).get(
          'retainedCount',
        ),
      ).toBe(remaining);
    });
  },
);

it('persists the confirmed receipt and returned count at the feed deadline', async () => {
  await withDataset(async ({ pass, verifier }) => {
    const page = feedEnvelope([fixtureVacancy]);
    const attempt = fixturePageAttempt(page);
    const { result, start } = await pass({
      id: runId,
      pages: [page],
      receiptAtMs: 6_000,
      settings: {
        ...fixtureSettings,
        budgets: { ...fixtureSettings.budgets, feedElapsedMs: 6_000 },
      },
    });
    expect(start).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ kind: 'completed', exitCode: 2 });
    const stored = await verifier.doc(`ingestionRuns/${runId}`).get();
    expect(stored.get('sources')).toMatchObject([
      {
        stopCodes: ['time_cap'],
        feedAttempts: 1,
        feedBytes: attempt.bytesRead,
        recordsReturned: 1,
        validatedFeedObservations: 0,
        newRecords: 0,
        accountingIncomplete: false,
      },
    ]);
    expect((await verifier.collection('ingestionVacancies').get()).size).toBe(
      0,
    );
  });
});
