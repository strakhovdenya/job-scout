import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionRepository,
  resetEmulatorDatabase,
  type IngestionRepository,
  type TransactionIo,
} from '@job-scout/firestore';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveSourceSettings } from '../../config.ts';
import { runIngestionPass, type RunIngestionDeps } from '../../run.ts';
import { fixturePageAttempt, recordFixtureCli } from '../jobicy-feed/cli.ts';
import { feedEnvelope, fixtureVacancy } from '../jobicy-feed/envelopes.ts';
import { fixtureSettings, observedAt, runId } from '../jobicy-feed/settings.ts';
import { noCost, trackedCommand } from './command.ts';
import { withRunFixture } from './fixture-runtime.ts';

type Client = ReturnType<typeof createFirestore>;
let clients: { db: Client; verifier: Client } | undefined;

beforeEach(async () => {
  await withRunFixture(process.env, async (config) => {
    const db = createFirestore(config);
    const verifier = createFirestore(config);
    clients = { db, verifier };
    await checkFirestoreConnectivity(verifier);
    await resetEmulatorDatabase(config);
  });
});

afterEach(async () => {
  const fixture = clients;
  clients = undefined;
  if (fixture === undefined) {
    return;
  }
  await withRunFixture(process.env, async (config) => {
    try {
      await resetEmulatorDatabase(config);
    } finally {
      await Promise.all([fixture.db.terminate(), fixture.verifier.terminate()]);
    }
  });
});

function fixturePass() {
  if (clients === undefined) {
    throw new Error('Missing verified Worker fixture');
  }
  const { db, verifier } = clients;
  const command = trackedCommand(420_000);
  const now = () => observedAt;
  const elapsedMs = () => 0;
  const transport = recordFixtureCli({
    results: [fixturePageAttempt(feedEnvelope([fixtureVacancy]))],
  });
  const settings = withRunFixture(process.env, (runtime) =>
    resolveSourceSettings({
      runtime,
      source: 'jobicy',
      settings: fixtureSettings,
      now: observedAt,
    }),
  );
  const input = {
    mode: 'offline',
    target: {
      environment: 'test',
      emulatorHost: '127.0.0.1:8080',
      projectId: 'demo-job-scout-test',
    },
    signal: new AbortController().signal,
    settings,
  } as const;
  const clocks = {
    now,
    elapsedMs,
    command,
    createDatasetId: () => '3173e788-c529-4027-84c6-b3957b8651fb',
  };
  const deps = {
    command,
    now,
    elapsedMs,
    createRunId: () => runId,
    attempt: transport.attempt,
    sleep: () => Promise.resolve(),
    jitterMs: () => 0,
    runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
  } satisfies Omit<RunIngestionDeps, 'repository'>;
  return { db, verifier, command, transport, input, clocks, deps };
}

it('uses one work hold for a physical opportunity across Worker and the real repository', async () => {
  const { db, verifier, command, transport, input, clocks, deps } =
    fixturePass();
  let stagedWrites = 0;
  const writeMethods = new Set(['set', 'create', 'update', 'delete']);
  const seam: TransactionIo = {
    runTransaction(maxAttempts, callback) {
      return db.runTransaction(
        (transaction) =>
          callback(
            new Proxy(transaction, {
              get(target, key, receiver: unknown) {
                const method: unknown = Reflect.get(target, key);
                if (typeof method !== 'function') {
                  return method;
                }
                return (...args: unknown[]): unknown => {
                  const result: unknown = Reflect.apply(method, target, args);
                  if (typeof key === 'string' && writeMethods.has(key)) {
                    stagedWrites += 1;
                  }
                  return result === target ? receiver : result;
                };
              },
            }),
          ),
        { maxAttempts },
      );
    },
    readStep: (ref) => ref.get(),
  };
  const real = createIngestionRepository(db, clocks, seam);
  const workSlices: {
    reservations: number;
    sdkWrites: number;
    chargedWrites: number;
  }[] = [];
  async function trackWork<T>(operation: () => Promise<T>): Promise<T> {
    const startingReservations = command.tryReserve.mock.calls.length;
    const startingCalls = stagedWrites;
    const startingCharges = command.used.writes;
    const result = await operation();
    workSlices.push({
      reservations: command.tryReserve.mock.calls.length - startingReservations,
      sdkWrites: stagedWrites - startingCalls,
      chargedWrites: command.used.writes - startingCharges,
    });
    return result;
  }
  const repository: IngestionRepository = {
    acquireLease: (token) => real.acquireLease(token),
    releaseLease: (lease) => real.releaseLease(lease),
    startRun: (lease, seed) => real.startRun(lease, seed),
    readHealth: () => real.readHealth(),
    listRuns: (query) => real.listRuns(query),
    resumeCollection: (request) => real.resumeCollection(request),
    finishRun: (lease, id, conclusion) => real.finishRun(lease, id, conclusion),
    reserveAttempt(request, batch) {
      return trackWork(() => real.reserveAttempt(request, batch));
    },
    checkAttemptAdmission(request) {
      expect(command.held.reads).toBeGreaterThan(0);
      return trackWork(() => real.checkAttemptAdmission(request));
    },
    commitAttemptReceipt(request) {
      return trackWork(() => real.commitAttemptReceipt(request));
    },
    commitObservations(request) {
      return trackWork(() => real.commitObservations(request));
    },
  };

  await expect(
    runIngestionPass(input, { ...deps, repository }),
  ).resolves.toMatchObject({
    kind: 'completed',
    exitCode: 0,
    run: { id: runId, result: 'success' },
  });
  expect(workSlices.length).toBeGreaterThanOrEqual(3);
  expect(workSlices.some(({ sdkWrites }) => sdkWrites > 0)).toBe(true);
  for (const slice of workSlices) {
    expect(slice.reservations).toBe(0);
    expect(slice.chargedWrites).toBe(slice.sdkWrites);
  }
  expect(transport.start).toHaveBeenCalledTimes(1);
  expect(command.held).toEqual(noCost);
  const run = await verifier.doc(`ingestionRuns/${runId}`).get();
  expect(run.get('sources')).toMatchObject([
    { feedAttempts: 1, newRecords: 1, recordsReturned: 1 },
  ]);
  expect(run.get('result')).toBe('success');
});

it('reports caller uncertainty after a real terminal commit with a lost acknowledgement and unavailable readback', async () => {
  const { db, verifier, transport, input, clocks, deps } = fixturePass();
  let finalizing = false;
  const seam: TransactionIo = {
    async runTransaction(maxAttempts, callback) {
      const result = await db.runTransaction(callback, { maxAttempts });
      if (finalizing) {
        throw new Error('Synthetic terminal acknowledgement lost');
      }
      return result;
    },
    async readStep(ref) {
      if (finalizing) {
        throw new Error('Synthetic terminal readback unavailable');
      }
      return ref.get();
    },
  };
  const real = createIngestionRepository(db, clocks, seam);
  const finish = real.finishRun.bind(real);
  real.finishRun = (lease, id, conclusion) => {
    finalizing = true;
    return finish(lease, id, conclusion);
  };

  await expect(
    runIngestionPass(input, { ...deps, repository: real }),
  ).resolves.toMatchObject({
    kind: 'uncertain',
    runId,
    reason: 'commit_uncertain',
  });
  expect(transport.start).toHaveBeenCalledTimes(1);
  expect(
    (await verifier.doc(`ingestionRuns/${runId}`).get()).data(),
  ).toMatchObject({
    result: 'success',
    finalization: { kind: 'finished' },
  });
});
