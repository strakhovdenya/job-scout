import { expect, it, vi } from 'vitest';
import type { IngestionRepository } from '@job-scout/firestore';
import { runIngestionCli, type PreviewCliDeps } from './cli.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';

const fixture = {
  JOBSCOUT_ENV: 'test',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
} as const;

function session(env: PreviewCliDeps['env'] = fixture) {
  const repository = {
    acquireLease: vi.fn<IngestionRepository['acquireLease']>(),
    releaseLease: vi.fn<IngestionRepository['releaseLease']>(),
    startRun: vi.fn<IngestionRepository['startRun']>(),
    checkAttemptAdmission:
      vi.fn<IngestionRepository['checkAttemptAdmission']>(),
    reserveAttempt: vi.fn<IngestionRepository['reserveAttempt']>(),
    commitAttemptReceipt: vi.fn<IngestionRepository['commitAttemptReceipt']>(),
    commitObservations: vi.fn<IngestionRepository['commitObservations']>(),
    finishRun: vi.fn<IngestionRepository['finishRun']>(),
    resumeCollection: vi.fn<IngestionRepository['resumeCollection']>(),
    readHealth: vi.fn<IngestionRepository['readHealth']>(),
    listRuns: vi.fn<IngestionRepository['listRuns']>(),
  } satisfies IngestionRepository;
  const close = vi.fn(() => Promise.resolve());
  const connect = vi.fn(() => Promise.resolve({ repository, close }));
  const controller = new AbortController();
  const deps = {
    env,
    now: () => observedAt,
    elapsedMs: vi.fn(() => 0),
    createRunId: () => runId,
    readSourceSettings: vi.fn(() => Promise.resolve(fixtureSettings)),
    signal: controller.signal,
    attempt: vi.fn<PreviewCliDeps['attempt']>(),
    stdout: vi.fn<(line: string) => void>(),
    stderr: vi.fn<(line: string) => void>(),
    persistent: {
      connect,
      createDatasetId: () => runId,
      sleep: () => Promise.resolve(),
      jitterMs: () => 0,
    },
  } satisfies PreviewCliDeps;
  return { deps, controller, connect, close, repository };
}

it.each([
  { JOBSCOUT_ENV: 'production' },
  { JOBSCOUT_PROVIDER_MODE: 'live_sources' },
  { GOOGLE_CLOUD_PROJECT: 'demo-job-scout-pilot' },
  { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081' },
])(
  'refuses an invalid persistent command tuple before connection',
  async (changed) => {
    const { deps, connect } = session({ ...fixture, ...changed });
    await expect(runIngestionCli(['run'], deps)).resolves.toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(deps.readSourceSettings).not.toHaveBeenCalled();
    expect(deps.attempt).not.toHaveBeenCalled();
  },
);

it('keeps continuation and run identifiers out of history output', async () => {
  const { deps, close, repository } = session();
  repository.listRuns.mockResolvedValue({
    items: [
      {
        id: runId,
        mode: 'offline',
        result: 'success',
        startedAt: observedAt,
        endedAt: observedAt,
        pilotId: null,
        slotId: null,
        sources: [],
      },
    ],
    next: 'fixtureContinuation',
  });
  await expect(runIngestionCli(['runs', '--limit', '1'], deps)).resolves.toBe(
    0,
  );
  expect(repository.listRuns).toHaveBeenCalledExactlyOnceWith({ limit: 1 });
  const output = deps.stdout.mock.calls[0]?.[0] ?? '';
  expect(output).toContain('"hasMore":true');
  expect(output).not.toContain(runId);
  expect(output).not.toContain('fixtureContinuation');
  expect(close).toHaveBeenCalledOnce();
});

it('closes the client after interruption and emits only a safe code', async () => {
  const { deps, controller, close, repository } = session();
  repository.readHealth.mockImplementation(() => {
    controller.abort(143);
    return Promise.reject(
      new Error('https://private.example/listing?cursor=raw'),
    );
  });
  await expect(runIngestionCli(['health'], deps)).resolves.toBe(143);
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('storage_failure');
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('includes client close in the inspection deadline', async () => {
  const { deps, close, repository } = session();
  repository.readHealth.mockResolvedValue([]);
  close.mockImplementation(() => {
    deps.elapsedMs.mockReturnValue(30_000);
    return Promise.resolve();
  });
  await expect(runIngestionCli(['health'], deps)).resolves.toBe(1);
  expect(deps.stdout).not.toHaveBeenCalled();
  expect(deps.stderr).toHaveBeenCalledExactlyOnceWith('time_cap');
});
