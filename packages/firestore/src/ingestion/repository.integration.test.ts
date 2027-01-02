import type { Firestore, Transaction } from '@google-cloud/firestore';
import {
  ingestedVacancySchema,
  vacancyObservationSchema,
  type AttemptReceipt,
  type SourceKey,
  type VacancyObservation,
} from '@job-scout/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionRepository,
  resetEmulatorDatabase,
  IngestionFinalizationUncertain,
  IngestionRepositoryError,
  type IngestionRepository,
  type Lease,
  type ReserveAttemptInput,
  type RunConclusion,
  type StatusBatchContext,
  type TransactionIo,
} from '../index.ts';
import { withFixtureTarget } from './test-fixtures/fixture-target.ts';
import {
  canonicalFixtureJson,
  datasetId,
  firstRunId,
  fixtureObservation,
  hashFixture,
  instant,
  knownWait,
  leaseToken,
  noFetched,
  runningSource,
  runSeed,
  successfulFinish,
} from './test-fixtures/run-documents.ts';
import {
  fixtureCommand,
  transactionFaults,
} from './test-fixtures/transaction-io.ts';

const firstToken = leaseToken;
const secondToken = 'ef57933b-51f0-46f8-bf41-ec77307b5a77';
const controlPath = 'ingestionControl/worker';
const runPath = `ingestionRuns/${firstRunId}`;
const healthPath = 'ingestionSources/jobicy';

let fixture: { db: Firestore; verifier: Firestore } | undefined;

beforeEach(async () => {
  await withFixtureTarget(process.env, async (config) => {
    const db = createFirestore(config);
    const verifier = createFirestore(config);
    fixture = { db, verifier };
    await checkFirestoreConnectivity(verifier);
    await resetEmulatorDatabase(config);
  });
});

afterEach(async () => {
  const clients = fixture;
  fixture = undefined;
  if (clients === undefined) {
    return;
  }

  await withFixtureTarget(process.env, async (config) => {
    try {
      await resetEmulatorDatabase(config);
    } finally {
      await Promise.all([clients.db.terminate(), clients.verifier.terminate()]);
    }
  });
});

function fixtureClients() {
  if (fixture === undefined) {
    throw new Error('The verified Firestore fixture did not open');
  }
  return fixture;
}

function openRepository() {
  const { db, verifier } = fixtureClients();
  const command = fixtureCommand();
  const clock = { now: instant, elapsedMs: 0 };
  const clocks = {
    now: () => clock.now,
    elapsedMs: () => clock.elapsedMs,
    createDatasetId: () => datasetId,
    command,
  };
  const faults = transactionFaults(db);
  return {
    repository: createIngestionRepository(db, clocks, faults.seam),
    replacement: () => createIngestionRepository(db, clocks),
    verifier,
    clock,
    faults,
    command,
  };
}

async function start(
  repository: IngestionRepository,
  id = firstRunId,
  token = firstToken,
) {
  const acquired = await repository.acquireLease(token);
  if (!acquired.ok) {
    throw new Error(`Expected fixture lease, got ${acquired.reason}`);
  }
  const admission = await repository.startRun(acquired.lease, runSeed(id));
  expect(admission).toMatchObject({
    kind: 'started',
    run: { id, result: 'running' },
  });
  return acquired.lease;
}

const partialReceipt: AttemptReceipt = {
  outcome: 'failed',
  failure: 'transport',
  status: 503,
  bytesRead: 17,
  retryNotBefore: knownWait,
};
const unsentReceipt: AttemptReceipt = {
  outcome: 'not_dispatched',
  failure: 'admission_refused',
  status: null,
  bytesRead: 0,
  retryNotBefore: null,
};
const okReceipt: AttemptReceipt = {
  outcome: 'json_body',
  failure: null,
  status: 200,
  bytesRead: 4,
  retryNotBefore: null,
};

function feed(lease: Lease, runId = firstRunId): ReserveAttemptInput {
  return {
    lease,
    runId,
    source: 'jobicy',
    phase: 'feed',
    sequence: 0,
    requestOrdinal: 0,
    attemptNumber: 1,
    maxBodyBytes: 128,
    statusMemberCount: null,
  };
}

function observationStep(
  lease: Lease,
  sequence: number,
  observations: readonly VacancyObservation[],
  runId = firstRunId,
) {
  return {
    lease,
    runId,
    source: 'jobicy' as const,
    sequence,
    observations,
    fetchedDelta: noFetched,
  };
}

async function reserve(
  repository: IngestionRepository,
  input: ReserveAttemptInput,
  context?: StatusBatchContext,
) {
  const result = await repository.reserveAttempt(input, context);
  if (!result.ok) {
    throw new Error(`Expected fixture reservation, got ${result.reason}`);
  }
  return result;
}

it('binds admission and reservation replays to the exact payload and one charged attempt', async () => {
  const { repository, verifier } = openRepository();
  const lease = await start(repository);
  const seed = runSeed();
  const stored = verifier.doc(runPath);
  expect((await stored.get()).get('admissionFingerprint')).toBe(
    hashFixture([
      'ingestion-start-v1',
      datasetId,
      0,
      leaseToken,
      firstRunId,
      seed,
    ]),
  );
  await expect(repository.startRun(lease, seed)).resolves.toMatchObject({
    kind: 'replayed',
  });
  const reservation = feed(lease);
  const first = await reserve(repository, reservation);

  await expect(repository.reserveAttempt(reservation)).resolves.toEqual(first);
  await expect(
    repository.reserveAttempt({ ...reservation, maxBodyBytes: 127 }),
  ).resolves.toEqual({
    ok: false,
    reason: 'step_conflict',
  });
  await expect(
    repository.commitObservations(observationStep(lease, 1, [])),
  ).resolves.toMatchObject({ kind: 'refused' });
  const snapshot = await stored.get();
  expect(snapshot.get('sources')).toMatchObject([
    { feedAttempts: 1, feedBytes: 0 },
  ]);
  const expectedFingerprint = hashFixture([
    'ingestion-step-v1',
    datasetId,
    0,
    leaseToken,
    firstRunId,
    'jobicy',
    0,
    'reserve_attempt',
    [['feed', 0, 1], 128, null, null],
  ]);
  expect(snapshot.get('progress')).toMatchObject([
    {
      outstandingAttempt: {
        attemptId: first.attemptId,
        sequence: 0,
        statusMemberCount: null,
      },
      lastStep: {
        operation: 'reserve_attempt',
        sequence: 0,
        payloadFingerprint: expectedFingerprint,
        result: first,
      },
    },
  ]);
});

it('persists the partial 503 receipt and restores its exact delta only once', async () => {
  const { repository, verifier, clock } = openRepository();
  const lease = await start(repository);
  const first = await reserve(repository, feed(lease));
  const request = {
    lease,
    attemptId: first.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  };
  const delta = { feedBytes: 17, statusBytes: 0, retryNotBefore: knownWait };

  await expect(repository.commitAttemptReceipt(request)).resolves.toEqual({
    kind: 'committed',
    delta,
  });
  await expect(repository.commitAttemptReceipt(request)).resolves.toEqual({
    kind: 'replayed',
    delta,
  });
  await expect(
    repository.commitAttemptReceipt({
      ...request,
      receipt: { ...partialReceipt, bytesRead: 18 },
    }),
  ).resolves.toEqual({ kind: 'refused', reason: 'step_conflict' });
  const snapshot = await verifier.doc(runPath).get();
  expect(snapshot.get('sources')).toMatchObject([
    { feedAttempts: 1, feedBytes: 17, retryAttempts: 0 },
  ]);
  expect(snapshot.get('progress')).toMatchObject([
    {
      outstandingAttempt: null,
      lastStep: {
        operation: 'commit_attempt_receipt',
        sequence: 1,
        receipt: partialReceipt,
        result: delta,
        payloadFingerprint:
          '93a551866b7eb65efd92c5cddd278346ba53f0bb939a58d27adf36048d7d91b1',
      },
    },
  ]);
  expect(
    (await verifier.doc(healthPath).get()).get('collection.retryNotBefore'),
  ).toBe(knownWait);
  clock.now = knownWait;
  const retry = await reserve(repository, {
    ...feed(lease),
    sequence: 2,
    attemptNumber: 2,
  });
  expect(retry.attemptId).toEqual({ ...first.attemptId, attemptNumber: 2 });
  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: retry.attemptId,
      sequence: 3,
      receipt: okReceipt,
    }),
  ).resolves.toMatchObject({ kind: 'committed', delta: { feedBytes: 4 } });
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { feedAttempts: 2, retryAttempts: 1, feedBytes: 21 },
  ]);
});

it('leaves the status application marker open after HTTP receipt', async () => {
  const { repository, verifier, clock, replacement } = openRepository();
  const lease = await start(repository);
  const batchId = {
    runId: firstRunId,
    source: 'jobicy' as const,
    requestOrdinal: 0,
  };
  const firstId = fixtureObservation().identity.recordId;
  const ids = [firstId, fixtureObservation(firstRunId, '18').identity.recordId];
  const context = { lease, batchId, requestedRecordIds: ids };
  const input: ReserveAttemptInput = {
    ...feed(lease),
    phase: 'status',
    statusMemberCount: 2,
  };
  for (const badContext of [
    undefined,
    { ...context, lease: { ...lease, token: secondToken } },
    { ...context, requestedRecordIds: ids.slice(0, 1) },
    { ...context, requestedRecordIds: [firstId, firstId] },
  ]) {
    await expect(
      repository.reserveAttempt(input, badContext),
    ).resolves.toMatchObject({ ok: false });
  }
  const first = await reserve(repository, input, context);
  const health = verifier.doc(healthPath);
  const initialMarker = {
    batch: { id: batchId, memberCount: 2, appliedCount: 0 },
    recoveryRequired: false,
  };
  expect((await health.get()).get('statusApplication')).toEqual(initialMarker);
  await repository.commitAttemptReceipt({
    lease,
    attemptId: first.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  });
  expect((await health.get()).get('statusApplication')).toEqual(initialMarker);

  clock.now = knownWait;
  const retryInput = { ...input, sequence: 2, attemptNumber: 2 } as const;
  await expect(
    repository.reserveAttempt(retryInput, {
      ...context,
      requestedRecordIds: [...ids].reverse(),
    }),
  ).resolves.toMatchObject({ ok: false });
  const retry = await reserve(repository, retryInput, context);
  expect(retry.attemptId).toEqual({ ...first.attemptId, attemptNumber: 2 });
  const run = verifier.doc(runPath);
  expect((await run.get()).get('progress')).toMatchObject([
    {
      outstandingAttempt: { previousAttemptPossiblyDispatched: true },
    },
  ]);
  await repository.commitAttemptReceipt({
    lease,
    attemptId: retry.attemptId,
    sequence: 3,
    receipt: okReceipt,
  });
  expect((await health.get()).get('statusApplication')).toEqual(initialMarker);
  for (const id of ids) {
    expect(
      JSON.stringify([(await run.get()).data(), (await health.get()).data()]),
    ).not.toContain(id);
  }
  clock.now = lease.expiresAt;
  await expect(replacement().acquireLease(secondToken)).resolves.toMatchObject({
    ok: true,
  });
  expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
    true,
  );
  expect((await run.get()).get('sources')).toMatchObject([
    { statusAttempts: 2, statusBytes: 21 },
  ]);
});

it('clears a provably all-unsent status batch on terminal accounting', async () => {
  const { repository, verifier } = openRepository();
  const lease = await start(repository);
  const context: StatusBatchContext = {
    lease,
    batchId: { runId: firstRunId, source: 'jobicy', requestOrdinal: 0 },
    requestedRecordIds: [fixtureObservation().identity.recordId],
  };
  const attempt = await reserve(
    repository,
    { ...feed(lease), phase: 'status', statusMemberCount: 1 },
    context,
  );
  await repository.commitAttemptReceipt({
    lease,
    attemptId: attempt.attemptId,
    sequence: 1,
    receipt: unsentReceipt,
  });

  await repository.finishRun(lease, firstRunId, successfulFinish);

  expect(
    (await verifier.doc(healthPath).get()).get('statusApplication'),
  ).toEqual({ batch: null, recoveryRequired: false });
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { statusAttempts: 1, statusBytes: 0 },
  ]);
});

it('cannot retry status from a restarted repository with no remembered ordered context', async () => {
  const { repository, verifier, clock, replacement } = openRepository();
  const lease = await start(repository);
  const context: StatusBatchContext = {
    lease,
    batchId: { runId: firstRunId, source: 'jobicy', requestOrdinal: 0 },
    requestedRecordIds: [fixtureObservation().identity.recordId],
  };
  const reservation: ReserveAttemptInput = {
    ...feed(lease),
    phase: 'status',
    statusMemberCount: 1,
  };
  const first = await reserve(repository, reservation, context);
  await repository.commitAttemptReceipt({
    lease,
    attemptId: first.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  });
  clock.now = knownWait;

  await expect(
    replacement().reserveAttempt(
      { ...reservation, sequence: 2, attemptNumber: 2 },
      context,
    ),
  ).resolves.toMatchObject({ ok: false });
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { statusAttempts: 1, retryAttempts: 0 },
  ]);
  expect(
    (await verifier.doc(healthPath).get()).get('statusApplication'),
  ).toMatchObject({
    batch: { id: context.batchId, memberCount: 1, appliedCount: 0 },
  });
});

it('records an unsent receipt for an exact reserved opportunity with zero bytes and no wait', async () => {
  const { repository, verifier, clock } = openRepository();
  const lease = await start(repository);
  const first = await reserve(repository, feed(lease));
  const request = { lease, attemptId: first.attemptId, deadlineMs: 4_000 };
  await expect(repository.checkAttemptAdmission(request)).resolves.toEqual({
    ok: true,
  });
  await expect(
    repository.checkAttemptAdmission({
      ...request,
      attemptId: { ...first.attemptId, attemptNumber: 2 },
    }),
  ).resolves.toMatchObject({ ok: false });
  clock.elapsedMs = request.deadlineMs;
  await expect(
    repository.checkAttemptAdmission(request),
  ).resolves.toMatchObject({ ok: false });

  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: first.attemptId,
      sequence: 1,
      receipt: unsentReceipt,
    }),
  ).resolves.toEqual({
    kind: 'committed',
    delta: { feedBytes: 0, statusBytes: 0, retryNotBefore: null },
  });
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { feedAttempts: 1, feedBytes: 0, accountingIncomplete: false },
  ]);
  expect(
    (await verifier.doc(healthPath).get()).get('collection.retryNotBefore'),
  ).toBeNull();
});

it('retains a charged unreceipted attempt and blocks resume and dispatch after takeover', async () => {
  const { repository, verifier, clock, replacement } = openRepository();
  const lease = await start(repository);
  const first = await reserve(repository, feed(lease));
  clock.now = lease.expiresAt;
  const nextRepository = replacement();
  const next = await nextRepository.acquireLease(secondToken);
  if (!next.ok) {
    throw new Error('Expected fixture takeover');
  }
  const health = verifier.doc(healthPath);
  expect((await health.get()).get('retryReceiptUncertain')).toEqual(
    first.attemptId,
  );
  expect((await verifier.doc(runPath).get()).data()).toMatchObject({
    result: 'interrupted',
    finalization: { kind: 'takeover' },
    sources: [{ feedAttempts: 1, feedBytes: 0, accountingIncomplete: true }],
  });
  clock.now = '2026-11-30T10:09:00.000Z';
  await expect(
    nextRepository.resumeCollection({
      lease: next.lease,
      source: 'jobicy',
      policyRevision: 'fixture-r4',
    }),
  ).resolves.toMatchObject({ ok: false });
  await expect(
    nextRepository.checkAttemptAdmission({
      lease: next.lease,
      attemptId: first.attemptId,
      deadlineMs: 420_000,
    }),
  ).resolves.toMatchObject({ ok: false });
  expect((await health.get()).get('retryReceiptUncertain')).toEqual(
    first.attemptId,
  );
});

it('exercises real SDK rollback, callback retry and lost acknowledgement through the fixture seam', async () => {
  const { db, verifier } = fixtureClients();
  const faults = transactionFaults(db);
  const witness = db.doc('testFixtureTransactions/sdk');
  const independent = verifier.doc(witness.path);
  const setWitness = (transaction: Transaction) => {
    transaction.set(witness, { committed: true });
    return Promise.resolve();
  };
  faults.enable('fail_before_commit');
  await expect(faults.seam.runTransaction(1, setWitness)).rejects.toThrow(
    'Synthetic precommit failure',
  );
  expect((await independent.get()).exists).toBe(false);
  const retry = transactionFaults(db);
  retry.enable('abort_callback', 'lose_ack');
  await expect(retry.seam.runTransaction(2, setWitness)).rejects.toThrow(
    'Synthetic lost acknowledgement',
  );
  expect(retry.entries).toBe(2);
  expect((await independent.get()).data()).toEqual({ committed: true });
  expect((await retry.seam.readStep(witness)).data()).toEqual({
    committed: true,
  });
  retry.makeReadbackUnavailable();
  await expect(retry.seam.readStep(witness)).rejects.toThrow(
    'Synthetic readback unavailable',
  );
});

it('enforces one two-attempt transaction budget across SDK and reconciliation', async () => {
  const { repository, verifier, faults, command } = openRepository();
  const lease = await start(repository);
  const attempt = await reserve(repository, feed(lease));
  const entriesBefore = faults.entries;
  const invocationsBefore = faults.invocations.length;
  const readsBefore = command.charged.reads;
  const writesBefore = command.charged.writes;
  faults.enable('abort_callback', 'lose_ack');

  const result = await repository.commitAttemptReceipt({
    lease,
    attemptId: attempt.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  });

  expect(['committed', 'replayed']).toContain(result.kind);
  expect(result).toMatchObject({
    delta: { feedBytes: 17, statusBytes: 0, retryNotBefore: knownWait },
  });
  expect(faults.entries - entriesBefore).toBe(2);
  expect(
    faults.invocations.slice(invocationsBefore).every((max) => max <= 2),
  ).toBe(true);
  expect(faults.readPaths).toContain(runPath);
  const run = await verifier.doc(runPath).get();
  expect(run.get('sources')).toMatchObject([
    { feedAttempts: 1, feedBytes: 17 },
  ]);
  expect(run.get('progress')).toMatchObject([
    { outstandingAttempt: null, lastStep: { sequence: 1 } },
  ]);
  expect(
    (await verifier.doc(healthPath).get()).get('collection.retryNotBefore'),
  ).toBe(knownWait);
  expect(command.charged.reads - readsBefore).toBeGreaterThanOrEqual(3);
  expect(command.charged.writes - writesBefore).toBeGreaterThanOrEqual(2);
  expect(command.reserved).toEqual({ reads: 0, writes: 0, deletes: 0 });
});

it('leaves no durable writes after precommit failures', async () => {
  const { repository, verifier, faults } = openRepository();
  const lease = await start(repository);
  const observation = fixtureObservation();
  const entries = faults.entries;
  faults.enable('fail_before_commit');

  const result = await repository.commitObservations(
    observationStep(lease, 0, [observation]),
  );

  expect(['refused', 'uncertain']).toContain(result.kind);
  expect(faults.entries - entries).toBeGreaterThanOrEqual(1);
  expect(faults.entries - entries).toBeLessThanOrEqual(2);
  expect(
    (
      await verifier
        .doc(`ingestionVacancies/${observation.identity.recordId}`)
        .get()
    ).exists,
  ).toBe(false);
  expect((await verifier.doc(runPath).get()).get('progress')).toEqual([
    { source: 'jobicy', outstandingAttempt: null, lastStep: null },
  ]);
});

it('uses its remaining callback to retry the exact work after an absent witness', async () => {
  const { repository, verifier, faults } = openRepository();
  const lease = await start(repository);
  const observation = fixtureObservation();
  const step = observationStep(lease, 0, [observation]);
  const original = faults.entries;
  faults.enable('fail_one_commit');

  const result = await repository.commitObservations(step);

  expect(result).toMatchObject({
    kind: 'committed',
    delta: { committed: { newRecords: 1 } },
  });
  expect(faults.entries - original).toBe(2);
  expect(faults.readPaths).toContain(runPath);
  expect(
    (
      await verifier
        .doc(`ingestionVacancies/${observation.identity.recordId}`)
        .get()
    ).exists,
  ).toBe(true);
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { newRecords: 1 },
  ]);
});

it.each(['unavailable', 'mismatched', 'superseded', 'past deadline'] as const)(
  'stops on %s witness after a real receipt commit',
  async (proof) => {
    const { repository, verifier, faults, clock, command } = openRepository();
    const lease = await start(repository);
    const attempt = await reserve(repository, feed(lease));
    const run = verifier.doc(runPath);
    faults.enable('lose_ack');
    if (proof === 'unavailable') {
      faults.makeReadbackUnavailable();
    } else if (proof === 'past deadline') {
      faults.atReadback(() => {
        clock.elapsedMs = command.deadlineMs;
      });
    } else {
      faults.atReadback(async () => {
        const snapshot = await run.get();
        const progress: unknown = snapshot.get('progress');
        if (!Array.isArray(progress)) {
          throw new Error('Expected durable progress');
        }
        const first: unknown = progress[0];
        if (
          first === null ||
          typeof first !== 'object' ||
          !('lastStep' in first) ||
          first.lastStep === null ||
          typeof first.lastStep !== 'object'
        ) {
          throw new Error('Expected an exact durable step to vary');
        }
        const step = {
          ...first.lastStep,
          sequence: proof === 'superseded' ? 2 : 1,
          payloadFingerprint: 'a'.repeat(64),
        };
        await run.update({
          progress: [
            { source: 'jobicy', outstandingAttempt: null, lastStep: step },
          ],
        });
      });
    }
    const entries = faults.entries;
    const result = await repository.commitAttemptReceipt({
      lease,
      attemptId: attempt.attemptId,
      sequence: 1,
      receipt: partialReceipt,
    });
    expect(['refused', 'uncertain']).toContain(result.kind);
    expect(faults.entries - entries).toBe(1);
    expect((await run.get()).get('sources')).toMatchObject([
      { feedBytes: 17, feedAttempts: 1 },
    ]);
    expect(
      (await verifier.doc(healthPath).get()).get('collection.retryNotBefore'),
    ).toBe(knownWait);
  },
);

it.each(['UTC expiry', 'command deadline'] as const)(
  'rechecks %s after an SDK read and refuses stale writes',
  async (boundary) => {
    const { repository, verifier, faults, clock, command } = openRepository();
    const lease = await start(repository);
    const attempt = await reserve(repository, feed(lease));
    let reads = 0;
    faults.afterSdkRead(() => {
      reads += 1;
      if (boundary === 'UTC expiry') {
        clock.now = lease.expiresAt;
      } else {
        clock.elapsedMs = command.deadlineMs;
      }
    });

    const result = await repository.commitAttemptReceipt({
      lease,
      attemptId: attempt.attemptId,
      sequence: 1,
      receipt: partialReceipt,
    });

    expect(result.kind).toBe('refused');
    expect(reads).toBeGreaterThan(0);
    expect((await verifier.doc(runPath).get()).get('progress')).toMatchObject([
      {
        outstandingAttempt: { attemptId: attempt.attemptId },
        lastStep: { sequence: 0, operation: 'reserve_attempt' },
      },
    ]);
    expect(
      (await verifier.doc(healthPath).get()).get('collection.retryNotBefore'),
    ).toBeNull();
  },
);

it('confirms release by exact control readback after a real commit drops its acknowledgement', async () => {
  const { repository, verifier, faults, command } = openRepository();
  const acquired = await repository.acquireLease(firstToken);
  if (!acquired.ok) {
    throw new Error('Expected fixture lease before release');
  }
  faults.enable('lose_ack');
  const previous = command.reservations.length;
  await expect(
    repository.releaseLease(acquired.lease),
  ).resolves.toBeUndefined();
  expect(faults.readPaths).toContain(controlPath);
  expect(
    command.reservations.slice(previous).map(({ bucket }) => bucket),
  ).toContain('finalization');
  expect((await verifier.doc(controlPath).get()).data()).toMatchObject({
    datasetId,
    generation: 0,
    lease: null,
    activeRunId: null,
  });
});

const goldenKey =
  'a88dd811ad80089920cf8e7d74435b23888c9cb2d27b039bc74ac9b39e720d8f';
const goldenFirst =
  'v1:a162a48512ea3ce26a91988d363c100cd85270f07ee219bcd7f3cfa0af8d715f';
const goldenContent =
  'ea574d958c7dc93f64ad13639d95fbb5cf8de31a6537b48bbe09f8d20528a933';
const goldenEdit =
  '57aab5722b5c7b74767c4d0b696e6d0b4360891fa3ba856c1b3902beaa1ecf2e';

it('validates stored identities and preserves original first inputs through replay', async () => {
  const { repository, verifier, clock } = openRepository();
  const lease = await start(repository);
  const observation = fixtureObservation();
  const path = `ingestionVacancies/${observation.identity.recordId}`;
  const record = verifier.doc(path);
  const step = observationStep(lease, 0, [observation]);
  await expect(repository.commitObservations(step)).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { newRecords: 1 } },
  });
  const first = {
    firstSeenAt: instant,
    firstRunId,
    firstPublishedAt: observation.publishedAt,
    firstSourceUpdatedAt: observation.sourceUpdatedAt,
    firstDedupKey: goldenKey,
    firstDedupFingerprint: goldenFirst,
    noveltyEvidence: { pair: null, bucketPending: false },
  };
  const initial: Record<string, unknown> | undefined = (
    await record.get()
  ).data();
  if (!initial) {
    throw new Error('Expected durable fixture vacancy');
  }
  const { source, dedupKey, ...domain } = initial;
  expect({ source, dedupKey }).toEqual({
    source: 'jobicy',
    dedupKey: goldenKey,
  });
  expect(ingestedVacancySchema.parse(domain)).toMatchObject({
    ...first,
    identity: observation.identity,
    contentHash: goldenContent,
    revision: 1,
    changedAt: null,
    changeFields: [],
    deleteAt: '2026-12-07T10:00:00.000Z',
  });
  await expect(repository.commitObservations(step)).resolves.toMatchObject({
    kind: 'replayed',
    delta: { committed: { newRecords: 1 } },
  });
  const operations: unknown = (await verifier.doc(runPath).get()).get(
    'progress',
  );
  expect(operations).toMatchObject([
    {
      lastStep: {
        payloadFingerprint: hashFixture([
          'ingestion-step-v1',
          datasetId,
          0,
          leaseToken,
          firstRunId,
          'jobicy',
          0,
          'commit_observations',
          [[observation], [0, 0, 0, 0, 0]],
        ]),
      },
    },
  ]);

  clock.now = '2026-11-30T10:00:01.000Z';
  const paragraph: VacancyObservation = {
    ...observation,
    observedAt: clock.now,
    content: {
      ...observation.content,
      description: {
        coverage: 'full_as_supplied',
        format: 'html',
        original:
          '<p>Design reliable systems.</p><p>Privacy Notice: synthetic only.</p>',
        text: 'Design reliable systems.\n\nPrivacy Notice: synthetic only.',
      },
    },
  };
  await expect(
    repository.commitObservations(observationStep(lease, 1, [paragraph])),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { unchangedRecords: 1, modifiedRecords: 0 } },
  });
  expect((await record.get()).data()).toMatchObject({
    ...first,
    revision: 1,
    contentHash: goldenContent,
    content: paragraph.content,
  });

  clock.now = '2026-11-30T10:00:02.000Z';
  const edited = {
    ...paragraph,
    observedAt: clock.now,
    content: { ...paragraph.content, title: 'Platform (C#) / Reliability' },
  };
  await expect(
    repository.commitObservations(observationStep(lease, 2, [edited])),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { modifiedRecords: 1 } },
  });
  const afterEdit = await record.get();
  expect(afterEdit.data()).toMatchObject({
    ...first,
    revision: 2,
    changeFields: ['title'],
    changedAt: clock.now,
  });
  expect(afterEdit.get('dedupKey')).toBe(
    hashFixture(['café signals gmbh', ['platform', 'c#', 'reliability']]),
  );
});

it.each([
  'missing first digest',
  'unsupported first digest',
  'invalid first digest',
  'wrong source scalar',
  'wrong lookup key',
  'wrong path identity',
] as const)(
  'refuses a stored vacancy with %s without manufacturing first-input proof',
  async (damage) => {
    const { repository, verifier, clock } = openRepository();
    const lease = await start(repository);
    const observation = fixtureObservation();
    const record = verifier.doc(
      `ingestionVacancies/${observation.identity.recordId}`,
    );
    await repository.commitObservations(
      observationStep(lease, 0, [observation]),
    );
    const stored = await record.get();
    const document: Record<string, unknown> | undefined = stored.data();
    if (!document) {
      throw new Error('Expected a fixture vacancy before corruption');
    }
    const corrupted = { ...document };
    switch (damage) {
      case 'missing first digest':
        delete corrupted.firstDedupFingerprint;
        break;
      case 'unsupported first digest':
        corrupted.firstDedupFingerprint = 'v2:' + 'a'.repeat(64);
        break;
      case 'invalid first digest':
        corrupted.firstDedupFingerprint = 'v1:bad';
        break;
      case 'wrong source scalar':
        corrupted.source = 'himalayas';
        break;
      case 'wrong lookup key':
        corrupted.dedupKey = 'a'.repeat(64);
        break;
      case 'wrong path identity':
        corrupted.identity = fixtureObservation(firstRunId, '18').identity;
        break;
    }
    await record.set(corrupted);
    clock.now = '2026-11-30T10:00:01.000Z';
    await expect(
      repository.commitObservations(
        observationStep(lease, 1, [{ ...observation, observedAt: clock.now }]),
      ),
    ).resolves.toEqual({ kind: 'refused', reason: 'unusable_record' });
    expect((await record.get()).data()).toEqual(corrupted);
  },
);

it('records date-only, stale and equal-version edits and counts a significant reversal once', async () => {
  const { repository, verifier, clock } = openRepository();
  const lease = await start(repository);
  const observation = fixtureObservation();
  const record = verifier.doc(
    `ingestionVacancies/${observation.identity.recordId}`,
  );
  await repository.commitObservations(observationStep(lease, 0, [observation]));
  clock.now = '2026-11-30T10:00:01.000Z';
  const dated = {
    ...observation,
    observedAt: clock.now,
    sourceUpdatedAt: instant,
  };
  await expect(
    repository.commitObservations(observationStep(lease, 1, [dated])),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { dateOnlyRecords: 1, modifiedRecords: 0 } },
  });
  expect((await record.get()).data()).toMatchObject({
    revision: 1,
    lastSourceDateChangeAt: clock.now,
    contentHash: goldenContent,
  });
  clock.now = '2026-11-30T10:00:02.000Z';
  const edit: VacancyObservation = {
    ...dated,
    observedAt: clock.now,
    content: {
      ...dated.content,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: 'Build fault-tolerant services.',
        text: 'Build fault-tolerant services.',
      },
    },
  };
  await expect(
    repository.commitObservations(observationStep(lease, 2, [edit])),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { modifiedRecords: 1, dateOnlyRecords: 0 } },
  });
  expect((await record.get()).data()).toMatchObject({
    revision: 2,
    changeFields: ['description'],
    contentHash: goldenEdit,
    diagnostics: ['source_version_conflict'],
  });
  clock.now = '2026-11-30T10:00:03.000Z';
  await expect(
    repository.commitObservations(
      observationStep(lease, 3, [{ ...observation, observedAt: clock.now }]),
    ),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { unchangedRecords: 1 } },
  });
  expect((await record.get()).data()).toMatchObject({
    revision: 2,
    contentHash: goldenEdit,
    lastSeenAt: clock.now,
    diagnostics: ['older_source_version'],
  });
  clock.now = '2026-11-30T10:00:04.000Z';
  await expect(
    repository.commitObservations(
      observationStep(lease, 4, [{ ...dated, observedAt: clock.now }]),
    ),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { modifiedRecords: 1 } },
  });
  expect((await record.get()).data()).toMatchObject({
    revision: 3,
    contentHash: goldenContent,
    firstDedupFingerprint: goldenFirst,
    firstSourceUpdatedAt: observation.sourceUpdatedAt,
    firstPublishedAt: observation.publishedAt,
  });
});

it('replays partial fixture commits and preserves interrupted run identity', async () => {
  const { repository, verifier, clock, replacement } = openRepository();
  const lease = await start(repository);
  const batch = Array.from({ length: 21 }, (_, i) =>
    fixtureObservation(firstRunId, String(i + 1)),
  );
  await expect(
    repository.commitObservations(observationStep(lease, 0, batch)),
  ).resolves.toEqual({ kind: 'refused', reason: 'invalid_input' });
  const first = observationStep(lease, 0, batch.slice(0, 20));
  await expect(repository.commitObservations(first)).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { newRecords: 20 } },
  });
  await expect(repository.commitObservations(first)).resolves.toMatchObject({
    kind: 'replayed',
    delta: { committed: { newRecords: 20 } },
  });
  await expect(
    repository.commitObservations({
      ...first,
      observations: [...first.observations].reverse(),
    }),
  ).resolves.toEqual({ kind: 'refused', reason: 'step_conflict' });
  await expect(
    repository.commitObservations(observationStep(lease, 2, [])),
  ).resolves.toMatchObject({ kind: 'refused' });
  clock.now = lease.expiresAt;
  const next = replacement();
  const adopted = await next.acquireLease(secondToken);
  if (!adopted.ok) {
    throw new Error('Expected fixture takeover');
  }
  const secondRun = '26ae6cee-7f47-4cac-96de-b20418e45b1d';
  await expect(
    next.startRun(adopted.lease, runSeed(secondRun, clock.now)),
  ).resolves.toMatchObject({ kind: 'started' });

  expect((await verifier.collection('ingestionVacancies').get()).size).toBe(20);
  expect((await verifier.doc(runPath).get()).data()).toMatchObject({
    id: firstRunId,
    result: 'interrupted',
    endedAt: lease.expiresAt,
    sources: [{ newRecords: 20 }],
    finalization: { kind: 'takeover' },
  });
  expect((await verifier.doc(controlPath).get()).data()).toMatchObject({
    firstAdmittedRunId: firstRunId,
    activeRunId: secondRun,
    retainedCounts: { jobicy: 20 },
  });
});

it('includes server-owned fields when enforcing the vacancy byte ceiling', async () => {
  const { repository, verifier } = openRepository();
  const lease = await start(repository);
  const observation = fixtureObservation();
  const content: VacancyObservation['content'] = {
    ...observation.content,
    description: {
      coverage: 'full_as_supplied',
      format: 'html',
      original: 'x'.repeat(65536),
      text: 'a'.repeat(65536),
    },
    employmentTypes: Array.from({ length: 64 }, (_, i) =>
      String(i).padStart(200, 'x'),
    ),
    seniority: Array.from({ length: 64 }, (_, i) =>
      String(i).padStart(200, 'y'),
    ),
  };
  const body = { ...observation, content };
  const extra = 160 * 1024 - Buffer.byteLength(JSON.stringify(body)) - 1;
  expect(extra).toBeGreaterThan(0);
  content.description.original = '"'.repeat(extra) + 'x'.repeat(65536 - extra);
  expect(vacancyObservationSchema.safeParse(body).success).toBe(true);

  await expect(
    repository.commitObservations(observationStep(lease, 0, [body])),
  ).resolves.toMatchObject({ kind: 'refused' });
  expect((await verifier.collection('ingestionVacancies').get()).empty).toBe(
    true,
  );
});

function historyId(index: number) {
  return '14dada91-24fa-4bc6-8ca0-' + String(index).padStart(12, '0');
}

async function seedHistory(verifier: Firestore, lease: Lease, count: number) {
  const batch = verifier.batch();
  const { expiresAt: _expiresAt, ...fence } = lease;
  for (let index = 1; index <= count; index += 1) {
    const id = historyId(index);
    const seed = runSeed(id);
    batch.set(verifier.doc(`ingestionRuns/${id}`), {
      ...seed,
      result: 'success',
      endedAt: instant,
      sources: seed.sources.map((source) => ({
        ...source,
        collectionOutcome: 'success',
        stopCodes: ['exhausted'],
      })),
      fence,
      admissionFingerprint: hashFixture([
        'ingestion-start-v1',
        datasetId,
        0,
        lease.token,
        id,
        seed,
      ]),
      progress: [
        { source: 'jobicy', outstandingAttempt: null, lastStep: null },
      ],
      finalization: {
        kind: 'finished',
        payloadFingerprint: hashFixture([
          'ingestion-finish-v1',
          datasetId,
          0,
          lease.token,
          id,
          successfulFinish,
        ]),
      },
    });
  }
  await batch.commit();
}

it('pages bounded run history by descending time and ID and admits at capacity by pruning', async () => {
  const { repository, verifier } = openRepository();
  await expect(repository.listRuns({})).resolves.toEqual({
    items: [],
    next: null,
  });
  const acquired = await repository.acquireLease(firstToken);
  if (!acquired.ok) {
    throw new Error('Expected history fixture lease');
  }
  const lease = acquired.lease;
  await seedHistory(verifier, lease, 64);
  const page = await repository.listRuns({});
  expect(page.items.map(({ id }) => id)).toEqual(
    Array.from({ length: 20 }, (_, i) => historyId(64 - i)),
  );
  expect(page.items[0]).not.toHaveProperty('fence');
  expect(page.items[0]).not.toHaveProperty('progress');
  expect(page.items[0]).not.toHaveProperty('admissionFingerprint');
  expect(page.items[0]).not.toHaveProperty('finalization');
  const anchor = Buffer.from(
    canonicalFixtureJson([
      'ingestion-runs-v1',
      datasetId,
      20,
      instant,
      historyId(45),
    ]),
  ).toString('base64url');
  expect(page.next).toBe(anchor);
  await verifier.doc(`ingestionRuns/${historyId(45)}`).delete();
  const afterAnchor = await repository.listRuns({ after: anchor });
  expect(afterAnchor.items[0]?.id).toBe(historyId(44));
  expect((await repository.listRuns({ limit: 50 })).items).toHaveLength(50);
  const unexpected = { limit: 5, extra: true };
  for (const invalid of [
    { limit: 51 },
    { limit: 0 },
    { limit: 1.5 },
    { after: anchor + '=' },
    { limit: 10, after: anchor },
    unexpected,
  ]) {
    await expect(repository.listRuns(invalid)).rejects.toBeInstanceOf(
      IngestionRepositoryError,
    );
    await expect(repository.listRuns(invalid)).rejects.toMatchObject({
      reason: 'invalid_query',
    });
  }
  await seedHistory(verifier, lease, 64);
  await expect(repository.startRun(lease, runSeed())).resolves.toMatchObject({
    kind: 'started',
  });
  expect((await verifier.collection('ingestionRuns').get()).size).toBe(64);
  expect(
    (await verifier.doc(`ingestionRuns/${historyId(1)}`).get()).exists,
  ).toBe(false);
  expect((await verifier.doc(runPath).get()).get('result')).toBe('running');
});

it('rejects corrupt lookahead and a page cursor from a different dataset', async () => {
  const { repository, verifier } = openRepository();
  const acquired = await repository.acquireLease(firstToken);
  if (!acquired.ok) {
    throw new Error('Expected history fixture lease');
  }
  await seedHistory(verifier, acquired.lease, 2);
  const wrongDataset = Buffer.from(
    canonicalFixtureJson([
      'ingestion-runs-v1',
      secondToken,
      1,
      instant,
      historyId(2),
    ]),
  ).toString('base64url');
  await expect(
    repository.listRuns({ limit: 1, after: wrongDataset }),
  ).rejects.toMatchObject({ reason: 'invalid_query' });
  await verifier.doc(`ingestionRuns/${historyId(1)}`).update({ endedAt: null });
  await expect(repository.listRuns({ limit: 1 })).rejects.toBeInstanceOf(
    IngestionRepositoryError,
  );
});

const operationalFailure: RunConclusion = {
  kind: 'finish',
  sources: [
    {
      source: 'jobicy',
      collection: { outcome: 'failed', errorClass: 'transport' },
      status: { outcome: 'not_applicable', errorClass: null },
      feedRemainder: 'unknown',
      stopCodes: ['transport'],
    },
  ],
};

it('suspends collection after three operational failures and resets only eligible health', async () => {
  const { repository, verifier } = openRepository();
  const lease = await start(repository);
  for (const id of [firstRunId, historyId(2), historyId(3)]) {
    if (id !== firstRunId) {
      await expect(
        repository.startRun(lease, runSeed(id)),
      ).resolves.toMatchObject({ kind: 'started' });
    }
    await expect(
      repository.finishRun(lease, id, operationalFailure),
    ).resolves.toMatchObject({ result: 'failed' });
  }
  const health = verifier.doc(healthPath);
  expect((await health.get()).data()).toMatchObject({
    consecutiveOperationalFailures: 3,
    suspensionReason: 'operational_failures',
    collection: { consecutiveFailures: 3, lastErrorClass: 'transport' },
    status: { consecutiveFailures: 0, lastErrorClass: null },
  });
  await health.update({ 'statusApplication.recoveryRequired': true });
  const input = {
    lease,
    source: 'jobicy' as const,
    policyRevision: 'fixture-r4',
  };
  await expect(
    repository.resumeCollection({
      ...input,
      policyRevision: 'stale-fixture-policy',
    }),
  ).resolves.toMatchObject({ ok: false });
  await verifier
    .doc(controlPath)
    .update({ cleanup: { kind: 'pending', reason: 'cleanup_pending' } });
  await expect(repository.resumeCollection(input)).resolves.toMatchObject({
    ok: false,
  });
  await verifier.doc(controlPath).update({ cleanup: { kind: 'clear' } });
  await expect(repository.resumeCollection(input)).resolves.toEqual({
    ok: true,
  });
  const publicHealth = await repository.readHealth();
  expect(publicHealth).toMatchObject([
    {
      source: 'jobicy',
      consecutiveOperationalFailures: 0,
      suspensionReason: null,
      collection: { consecutiveFailures: 0 },
      statusApplication: { recoveryRequired: true },
    },
  ]);
  expect(publicHealth[0]).not.toHaveProperty('lastPolicyFingerprint');
  expect(publicHealth[0]).not.toHaveProperty('retainedCount');
  expect((await verifier.collection('ingestionRuns').get()).size).toBe(3);
});

it('blocks access at receipt time without incrementing the operational streak', async () => {
  const { repository, verifier } = openRepository();
  const lease = await start(repository);
  const attempt = await reserve(repository, feed(lease));
  const receipt: AttemptReceipt = {
    outcome: 'http_error',
    failure: null,
    status: 403,
    bytesRead: 0,
    retryNotBefore: null,
  };
  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: attempt.attemptId,
      sequence: 1,
      receipt,
    }),
  ).resolves.toMatchObject({ kind: 'committed' });
  expect((await verifier.doc(healthPath).get()).data()).toMatchObject({
    blockedReason: 'access_denied',
    consecutiveOperationalFailures: 0,
    suspensionReason: null,
  });
  await expect(
    repository.reserveAttempt({
      ...feed(lease),
      sequence: 2,
      requestOrdinal: 1,
    }),
  ).resolves.toMatchObject({ ok: false });
});

it('preserves a durable retry wait and refuses early resume until eligible', async () => {
  const { repository, verifier, clock } = openRepository();
  const lease = await start(repository);
  const attempt = await reserve(repository, feed(lease));
  await repository.commitAttemptReceipt({
    lease,
    attemptId: attempt.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  });
  await repository.finishRun(lease, firstRunId, operationalFailure);
  const health = verifier.doc(healthPath);
  await health.update({
    blockedReason: 'access_denied',
    suspensionReason: 'operational_failures',
  });
  const input = {
    lease,
    source: 'jobicy' as const,
    policyRevision: 'fixture-r4',
  };
  await expect(repository.resumeCollection(input)).resolves.toMatchObject({
    ok: false,
  });
  clock.now = knownWait;
  await expect(repository.resumeCollection(input)).resolves.toEqual({
    ok: true,
  });
  expect((await health.get()).data()).toMatchObject({
    blockedReason: null,
    suspensionReason: null,
    collection: { retryNotBefore: knownWait },
  });
});

it('recovers a receipt serialized before replacement while the old acknowledgement is delayed', async () => {
  const { repository, verifier, faults, clock, replacement } = openRepository();
  const lease = await start(repository);
  const attempt = await reserve(repository, feed(lease));
  const original = {
    lease,
    attemptId: attempt.attemptId,
    sequence: 1,
    receipt: partialReceipt,
  };
  const committed = Promise.withResolvers<string>();
  const acknowledge = Promise.withResolvers<string>();
  faults.holdAfterCommit(async () => {
    committed.resolve('committed');
    await acknowledge.promise;
  });
  faults.enable('lose_ack');
  faults.makeReadbackUnavailable();
  const late = repository.commitAttemptReceipt(original);
  const lateResult = Promise.allSettled([late]);
  try {
    expect(
      await Promise.race([committed.promise, lateResult.then(() => 'settled')]),
    ).toBe('committed');
    expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
      { feedBytes: 17 },
    ]);
    clock.now = lease.expiresAt;
    const next = replacement();
    const takeover = await next.acquireLease(secondToken);
    if (!takeover.ok) {
      throw new Error('Expected replacement lease');
    }
    await expect(
      next.commitAttemptReceipt({ ...original, lease: takeover.lease }),
    ).resolves.toMatchObject({
      kind: 'replayed',
      delta: { feedBytes: 17, retryNotBefore: knownWait },
    });
    await expect(
      next.checkAttemptAdmission({
        lease: takeover.lease,
        attemptId: attempt.attemptId,
        deadlineMs: 420_000,
      }),
    ).resolves.toMatchObject({ ok: false });
  } finally {
    acknowledge.resolve('released');
    await lateResult;
  }
  expect(await late).toMatchObject({ kind: 'uncertain' });
  expect((await verifier.doc(runPath).get()).get('sources')).toMatchObject([
    { feedAttempts: 1, feedBytes: 17 },
  ]);
});

it.each([
  'exact readback',
  'unavailable readback',
  'precommit failure',
] as const)(
  'finalizes the durable run with %s and preserves caller certainty',
  async (proof) => {
    const { repository, verifier, faults, command } = openRepository();
    const lease = await start(repository);
    const fingerprint = hashFixture([
      'ingestion-finish-v1',
      datasetId,
      0,
      leaseToken,
      firstRunId,
      successfulFinish,
    ]);
    if (proof === 'precommit failure') {
      faults.enable('fail_before_commit');
    } else {
      faults.enable('lose_ack');
    }
    if (proof === 'unavailable readback') {
      faults.makeReadbackUnavailable();
    }
    const beginning = command.reservations.length;
    const finish = repository.finishRun(lease, firstRunId, successfulFinish);
    if (proof === 'exact readback') {
      await expect(finish).resolves.toMatchObject({
        id: firstRunId,
        result: 'success',
        endedAt: instant,
      });
    } else {
      await expect(finish).rejects.toBeInstanceOf(
        IngestionFinalizationUncertain,
      );
      await expect(finish).rejects.toMatchObject({
        runId: firstRunId,
        reason: 'commit_uncertain',
      });
    }

    const run = await verifier.doc(runPath).get();
    const control = await verifier.doc(controlPath).get();
    if (proof === 'precommit failure') {
      expect(run.data()).toMatchObject({
        result: 'running',
        endedAt: null,
        finalization: null,
      });
      expect(control.get('activeRunId')).toBe(firstRunId);
    } else {
      expect(run.data()).toMatchObject({
        result: 'success',
        finalization: { kind: 'finished', payloadFingerprint: fingerprint },
      });
      expect(control.get('activeRunId')).toBeNull();
    }
    expect(
      command.reservations.slice(beginning).map(({ bucket }) => bucket),
    ).toContain('finalization');
    expect(faults.readPaths).toContain(runPath);
  },
);

it('grants one of two concurrent leases on the same dataset', async () => {
  const { db, verifier } = fixtureClients();
  const clocks = {
    now: () => '2026-11-30T10:00:00.000Z',
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: fixtureCommand(),
  };
  const first = createIngestionRepository(db, clocks);
  const second = createIngestionRepository(db, clocks);

  const results = await Promise.all([
    first.acquireLease(firstToken),
    second.acquireLease(secondToken),
  ]);

  expect(results.map((result) => result.ok).sort()).toEqual([false, true]);
  const winner = results.find((result) => result.ok);
  expect(winner?.lease.expiresAt).toBe('2026-11-30T10:08:00.000Z');
  const control = await verifier.doc(controlPath).get();
  expect(control.exists).toBe(true);
});

it('takes over at the stored expiry and rejects a release from the old fence', async () => {
  const { db, verifier } = fixtureClients();
  let now = '2026-11-30T10:00:00.000Z';
  const clocks = {
    now: () => now,
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: fixtureCommand(),
  };
  const first = createIngestionRepository(db, clocks);
  const second = createIngestionRepository(db, clocks);
  const initial = await first.acquireLease(firstToken);
  if (!initial.ok) {
    throw new Error(`Initial lease refused: ${initial.reason}`);
  }

  now = '2026-11-30T10:07:59.999Z';
  await expect(second.acquireLease(secondToken)).resolves.toMatchObject({
    ok: false,
  });
  now = '2026-11-30T10:08:00.000Z';
  const takeover = await second.acquireLease(secondToken);
  expect(takeover).toMatchObject({
    ok: true,
    lease: {
      datasetId: initial.lease.datasetId,
      token: secondToken,
      expiresAt: '2026-11-30T10:16:00.000Z',
    },
  });

  const control = verifier.doc(controlPath);
  const replaced = await control.get();
  // A stale release may report refusal to its caller. The stored fence is authoritative.
  await Promise.allSettled([first.releaseLease(initial.lease)]);
  const afterRelease = await control.get();
  expect(replaced.updateTime).toBeDefined();
  expect(afterRelease.updateTime).toStrictEqual(replaced.updateTime);
  expect(afterRelease.data()).toStrictEqual(replaced.data());
});

it('checks the replacement fence when a delayed transaction callback starts', async () => {
  const { db, verifier } = fixtureClients();
  let now = '2026-11-30T10:00:00.000Z';
  const clocks = {
    now: () => now,
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: fixtureCommand(),
  };
  const callbackEntered = Promise.withResolvers<'entered'>();
  const continueCallback = Promise.withResolvers<'continue'>();
  let delayCallback = false;
  const transactionIo: TransactionIo = {
    runTransaction(maxAttempts, callback) {
      return db.runTransaction(
        async (transaction) => {
          if (delayCallback) {
            callbackEntered.resolve('entered');
            await continueCallback.promise;
          }
          return callback(transaction);
        },
        { maxAttempts },
      );
    },
    readStep: (ref) => ref.get(),
  };
  const first = createIngestionRepository(db, clocks, transactionIo);
  const second = createIngestionRepository(db, clocks);
  const initial = await first.acquireLease(firstToken);
  if (!initial.ok) {
    throw new Error(`Initial lease refused: ${initial.reason}`);
  }

  delayCallback = true;
  const release = first.releaseLease(initial.lease);
  const releaseSettled = Promise.allSettled([release]);
  const control = verifier.doc(controlPath);
  try {
    const firstEvent = await Promise.race([
      callbackEntered.promise,
      releaseSettled.then(() => 'settled'),
    ]);
    expect(firstEvent).toBe('entered');
    now = '2026-11-30T10:08:00.000Z';
    await expect(second.acquireLease(secondToken)).resolves.toMatchObject({
      ok: true,
      lease: { token: secondToken },
    });
    const replacement = await control.get();
    expect(replacement.updateTime).toBeDefined();

    continueCallback.resolve('continue');
    await releaseSettled;

    const afterRelease = await control.get();
    expect(afterRelease.updateTime).toStrictEqual(replacement.updateTime);
    expect(afterRelease.data()).toStrictEqual(replacement.data());
  } finally {
    continueCallback.resolve('continue');
    await releaseSettled;
  }
});

it('parses legacy two-source ingestionControl without greenhouse keys and rejects greenhouse status attempts', async () => {
  const { repository, verifier } = openRepository();

  await verifier.doc(controlPath).set({
    datasetId,
    generation: 0,
    cleanup: { kind: 'clear' },
    lease: null,
    activeRunId: null,
    firstAdmittedRunId: null,
    retainedCounts: { jobicy: 0, himalayas: 0 },
    deletionGaps: { jobicy: false, himalayas: false },
    pilotFingerprint: null,
    admittedSlotMask: 0,
  });

  const acquired = await repository.acquireLease(firstToken);
  expect(acquired).toMatchObject({
    ok: true,
    lease: {
      datasetId,
      generation: 0,
      token: firstToken,
    },
  });
  if (!acquired.ok) {
    return;
  }
  const { lease } = acquired;

  const updatedControl = await verifier.doc(controlPath).get();
  expect(updatedControl.data()).toMatchObject({
    retainedCounts: { jobicy: 0, himalayas: 0, greenhouse: 0 },
    deletionGaps: { jobicy: false, himalayas: false, greenhouse: false },
  });

  const greenhouseSeed = {
    id: firstRunId,
    mode: 'offline' as const,
    startedAt: instant,
    endedAt: null,
    pilotId: null,
    slotId: null,
    result: 'running' as const,
    sources: [
      {
        ...runningSource,
        source: 'greenhouse' as const,
        effectiveSettings: {
          kind: 'fixture_ready' as const,
          enabled: true as const,
          policyState: 'allowed' as const,
          policyRevision: 'greenhouse-fixture-v1',
          blockReason: null,
          snapshot: {
            filters: {
              boards: ['acmecloud'],
              departmentIncludeKeywords: ['engineering'],
            },
            budgets: {
              maxPages: 1,
              maxRecords: 100,
              maxFeedAttempts: 2,
              maxStatusAttempts: 0,
              maxAttempts: 2,
              maxFeedBodyBytes: 4_194_304,
              maxStatusBodyBytes: 0,
              maxFeedBytes: 16_777_216,
              maxStatusBytes: 0,
              maxBytes: 16_777_216,
              maxElapsedMs: 360_000,
              feedElapsedMs: 300_000,
              attemptTimeoutMs: 15_000,
              minRequestSpacingMs: 1_000,
              maxRetainedRecords: 2_800,
              confirmationIntervalMs: 86_400_000,
              maxRetries: 1 as const,
            },
            policy: {
              references: ['https://developers.greenhouse.io/job-board.html'],
              verifiedOn: '2026-11-29',
              validUntil: '2026-12-07T10:00:00.000Z',
              scope: 'private_local' as const,
              collect: 'allowed' as const,
              status: 'allowed' as const,
              store: 'allowed' as const,
              display: 'allowed' as const,
              measure: 'allowed' as const,
              export: 'blocked' as const,
              ai: 'blocked' as const,
              retention: 'greenhouse_curated' as const,
              retainNonIdentifyingAggregates: false,
            },
          },
        },
      },
    ],
  };

  await expect(
    repository.startRun(lease, greenhouseSeed),
  ).resolves.toMatchObject({
    kind: 'started',
    run: { id: firstRunId, result: 'running' },
  });

  const greenhouseStatusAttempt = {
    runId: firstRunId,
    source: 'greenhouse' as const,
    phase: 'status' as const,
    requestOrdinal: 0,
    attemptNumber: 1 as const,
  };
  const statusContext = {
    lease,
    batchId: {
      runId: firstRunId,
      source: 'greenhouse' as const,
      requestOrdinal: 0,
    },
    requestedRecordIds: ['a'.repeat(64)],
  };

  await expect(
    repository.reserveAttempt(
      {
        lease,
        ...greenhouseStatusAttempt,
        sequence: 0,
        maxBodyBytes: 128,
        statusMemberCount: 1,
      },
      statusContext,
    ),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.checkAttemptAdmission({
      lease,
      attemptId: greenhouseStatusAttempt,
      deadlineMs: 1_000,
    }),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: greenhouseStatusAttempt,
      sequence: 0,
      receipt: okReceipt,
    }),
  ).resolves.toStrictEqual({ kind: 'refused', reason: 'invalid_input' });

  await expect(
    repository.reserveAttempt({
      lease,
      runId: firstRunId,
      source: 'greenhouse',
      phase: 'feed',
      sequence: 0,
      requestOrdinal: 0,
      attemptNumber: 1,
      maxBodyBytes: 128,
      statusMemberCount: null,
    }),
  ).resolves.toMatchObject({
    ok: true,
    attemptId: {
      runId: firstRunId,
      source: 'greenhouse',
      phase: 'feed',
      requestOrdinal: 0,
      attemptNumber: 1,
    },
  });
});

it('supports ashby feed ingestion, rejects ashby status phase, and defaults missing legacy control fields', async () => {
  const { repository, verifier } = openRepository();

  await verifier.doc(controlPath).set({
    datasetId,
    generation: 0,
    cleanup: { kind: 'clear' },
    lease: null,
    activeRunId: null,
    firstAdmittedRunId: null,
    retainedCounts: { jobicy: 0, himalayas: 0, greenhouse: 0 },
    deletionGaps: { jobicy: false, himalayas: false, greenhouse: false },
    pilotFingerprint: null,
    admittedSlotMask: 0,
  });

  const acquired = await repository.acquireLease(firstToken);
  expect(acquired).toMatchObject({
    ok: true,
    lease: {
      datasetId,
      generation: 0,
      token: firstToken,
    },
  });
  if (!acquired.ok) {
    return;
  }
  const { lease } = acquired;

  const updatedControl = await verifier.doc(controlPath).get();
  expect(updatedControl.data()).toMatchObject({
    retainedCounts: { jobicy: 0, himalayas: 0, greenhouse: 0, ashby: 0 },
    deletionGaps: {
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
    },
  });

  const ashbySeed = {
    id: firstRunId,
    mode: 'offline' as const,
    startedAt: instant,
    endedAt: null,
    pilotId: null,
    slotId: null,
    result: 'running' as const,
    sources: [
      {
        ...runningSource,
        source: 'ashby' as const,
        effectiveSettings: {
          kind: 'fixture_ready' as const,
          enabled: true as const,
          policyState: 'allowed' as const,
          policyRevision: 'ashby-fixture-v1',
          blockReason: null,
          snapshot: {
            filters: {
              boards: ['acme-cloud'],
              departmentIncludeKeywords: ['engineering'],
            },
            budgets: {
              maxPages: 1,
              maxRecords: 100,
              maxFeedAttempts: 2,
              maxStatusAttempts: 0,
              maxAttempts: 2,
              maxFeedBodyBytes: 8_388_608,
              maxStatusBodyBytes: 0,
              maxFeedBytes: 16_777_216,
              maxStatusBytes: 0,
              maxBytes: 16_777_216,
              maxElapsedMs: 360_000,
              feedElapsedMs: 300_000,
              attemptTimeoutMs: 15_000,
              minRequestSpacingMs: 1_000,
              maxRetainedRecords: 2_800,
              confirmationIntervalMs: 86_400_000,
              maxRetries: 1 as const,
            },
            policy: {
              references: [
                'https://developers.ashbyhq.com/docs/public-job-posting-api',
              ],
              verifiedOn: '2026-12-31',
              validUntil: '2027-06-01T00:00:00.000Z',
              scope: 'private_local' as const,
              collect: 'allowed' as const,
              status: 'allowed' as const,
              store: 'allowed' as const,
              display: 'allowed' as const,
              measure: 'allowed' as const,
              export: 'blocked' as const,
              ai: 'blocked' as const,
              retention: 'ashby_curated' as const,
              retainNonIdentifyingAggregates: false,
            },
          },
        },
      },
    ],
  };

  await expect(repository.startRun(lease, ashbySeed)).resolves.toMatchObject({
    kind: 'started',
    run: { id: firstRunId, result: 'running' },
  });

  const ashbyStatusAttempt = {
    runId: firstRunId,
    source: 'ashby' as const,
    phase: 'status' as const,
    requestOrdinal: 0,
    attemptNumber: 1 as const,
  };
  const statusContext = {
    lease,
    batchId: {
      runId: firstRunId,
      source: 'ashby' as const,
      requestOrdinal: 0,
    },
    requestedRecordIds: ['a'.repeat(64)],
  };

  await expect(
    repository.reserveAttempt(
      {
        lease,
        ...ashbyStatusAttempt,
        sequence: 0,
        maxBodyBytes: 128,
        statusMemberCount: 1,
      },
      statusContext,
    ),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.checkAttemptAdmission({
      lease,
      attemptId: ashbyStatusAttempt,
      deadlineMs: 1_000,
    }),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: ashbyStatusAttempt,
      sequence: 0,
      receipt: okReceipt,
    }),
  ).resolves.toStrictEqual({ kind: 'refused', reason: 'invalid_input' });

  await expect(
    repository.reserveAttempt({
      lease,
      runId: firstRunId,
      source: 'ashby',
      phase: 'feed',
      sequence: 0,
      requestOrdinal: 0,
      attemptNumber: 1,
      maxBodyBytes: 128,
      statusMemberCount: null,
    }),
  ).resolves.toMatchObject({
    ok: true,
    attemptId: {
      runId: firstRunId,
      source: 'ashby',
      phase: 'feed',
      requestOrdinal: 0,
      attemptNumber: 1,
    },
  });
});

it('persists lever feed observations and rejects status phase for lever', async () => {
  const { repository, verifier } = openRepository();

  await verifier.doc(controlPath).set({
    datasetId,
    generation: 0,
    cleanup: { kind: 'clear' },
    lease: null,
    activeRunId: null,
    firstAdmittedRunId: null,
    retainedCounts: { jobicy: 0, himalayas: 0, greenhouse: 0, ashby: 0 },
    deletionGaps: {
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
    },
    pilotFingerprint: null,
    admittedSlotMask: 0,
  });

  const acquired = await repository.acquireLease(firstToken);
  expect(acquired).toMatchObject({
    ok: true,
    lease: {
      datasetId,
      generation: 0,
      token: firstToken,
    },
  });
  if (!acquired.ok) {
    return;
  }
  const { lease } = acquired;

  const updatedControl = await verifier.doc(controlPath).get();
  expect(updatedControl.data()).toMatchObject({
    retainedCounts: {
      jobicy: 0,
      himalayas: 0,
      greenhouse: 0,
      ashby: 0,
      lever: 0,
    },
    deletionGaps: {
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
      lever: false,
    },
  });

  const leverSeed = {
    id: firstRunId,
    mode: 'offline' as const,
    startedAt: instant,
    endedAt: null,
    pilotId: null,
    slotId: null,
    result: 'running' as const,
    sources: [
      {
        ...runningSource,
        source: 'lever' as const,
        effectiveSettings: {
          kind: 'fixture_ready' as const,
          enabled: true as const,
          policyState: 'allowed' as const,
          policyRevision: 'lever-fixture-v1',
          blockReason: null,
          snapshot: {
            filters: {
              boards: ['acme-cloud'],
              euBoards: ['acme-eu'],
              departmentIncludeKeywords: ['engineering'],
              seniorityExcludeKeywords: ['intern'],
            },
            budgets: {
              maxPages: 2,
              maxRecords: 100,
              maxFeedAttempts: 4,
              maxStatusAttempts: 0,
              maxAttempts: 4,
              maxFeedBodyBytes: 8_388_608,
              maxStatusBodyBytes: 0,
              maxFeedBytes: 16_777_216,
              maxStatusBytes: 0,
              maxBytes: 16_777_216,
              maxElapsedMs: 360_000,
              feedElapsedMs: 300_000,
              attemptTimeoutMs: 15_000,
              minRequestSpacingMs: 1_000,
              maxRetainedRecords: 2_800,
              confirmationIntervalMs: 86_400_000,
              maxRetries: 1 as const,
            },
            policy: {
              references: ['https://github.com/lever/postings-api'],
              verifiedOn: '2027-01-01',
              validUntil: '2027-07-01T00:00:00.000Z',
              scope: 'private_local' as const,
              collect: 'allowed' as const,
              status: 'allowed' as const,
              store: 'allowed' as const,
              display: 'allowed' as const,
              measure: 'allowed' as const,
              export: 'blocked' as const,
              ai: 'blocked' as const,
              retention: 'lever_curated' as const,
              retainNonIdentifyingAggregates: false,
            },
          },
        },
      },
    ],
  };

  await expect(repository.startRun(lease, leverSeed)).resolves.toMatchObject({
    kind: 'started',
    run: { id: firstRunId, result: 'running' },
  });

  const leverStatusAttempt = {
    runId: firstRunId,
    source: 'lever' as const,
    phase: 'status' as const,
    requestOrdinal: 0,
    attemptNumber: 1 as const,
  };
  const statusContext = {
    lease,
    batchId: {
      runId: firstRunId,
      source: 'lever' as const,
      requestOrdinal: 0,
    },
    requestedRecordIds: ['a'.repeat(64)],
  };

  await expect(
    repository.reserveAttempt(
      {
        lease,
        ...leverStatusAttempt,
        sequence: 0,
        maxBodyBytes: 128,
        statusMemberCount: 1,
      },
      statusContext,
    ),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.checkAttemptAdmission({
      lease,
      attemptId: leverStatusAttempt,
      deadlineMs: 1_000,
    }),
  ).resolves.toStrictEqual({ ok: false, reason: 'invalid_input' });

  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: leverStatusAttempt,
      sequence: 0,
      receipt: okReceipt,
    }),
  ).resolves.toStrictEqual({ kind: 'refused', reason: 'invalid_input' });

  const reserved = await repository.reserveAttempt({
    lease,
    runId: firstRunId,
    source: 'lever',
    phase: 'feed',
    sequence: 0,
    requestOrdinal: 0,
    attemptNumber: 1,
    maxBodyBytes: 128,
    statusMemberCount: null,
  });
  expect(reserved).toMatchObject({
    ok: true,
    attemptId: {
      runId: firstRunId,
      source: 'lever',
      phase: 'feed',
      requestOrdinal: 0,
      attemptNumber: 1,
    },
  });
  if (!reserved.ok) {
    return;
  }

  await expect(
    repository.commitAttemptReceipt({
      lease,
      attemptId: reserved.attemptId,
      sequence: 1,
      receipt: okReceipt,
    }),
  ).resolves.toMatchObject({ kind: 'committed', delta: { feedBytes: 4 } });

  const externalId = 'acme-eu:a1b2c3d4-5e6f-4789-8abc-1234567890ef';
  const recordId = hashFixture(['lever', externalId]);
  const leverObservation: VacancyObservation = {
    ...fixtureObservation(firstRunId),
    identity: {
      source: 'lever',
      externalId,
      recordId,
    },
    origin: {
      sourceName: 'Lever',
      listingUrl:
        'https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef',
      attributionUrl: 'https://www.lever.co/',
      policyRevision: 'lever-fixture-v1',
      runId: firstRunId,
    },
    content: {
      ...fixtureObservation(firstRunId).content,
      title: 'Senior Backend Engineer (TypeScript)',
      employerName: 'acme-eu',
      sourceEmployerKey: 'acme-eu',
      locationText: 'Berlin, Germany; Remote - EU; DE; remote',
      workLocation: {
        kind: 'wording',
        text: 'Berlin, Germany; Remote - EU; DE; remote',
      },
      timezones: { kind: 'unknown' },
      application: {
        destination: {
          kind: 'employer_ats',
          url: 'https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef',
        },
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
  };

  expect(vacancyObservationSchema.safeParse(leverObservation).success).toBe(
    true,
  );

  await expect(
    repository.commitObservations({
      lease,
      runId: firstRunId,
      source: 'lever',
      sequence: 2,
      observations: [leverObservation],
      fetchedDelta: {
        pages: 0,
        recordsReturned: 0,
        validatedFeedObservations: 0,
        invalidItems: 0,
        repeatItems: 0,
      },
    }),
  ).resolves.toMatchObject({
    kind: 'committed',
    delta: { committed: { newRecords: 1 } },
  });

  const storedVacancy = await verifier
    .doc(`ingestionVacancies/${recordId}`)
    .get();
  expect(storedVacancy.exists).toBe(true);
  const {
    source: storedSource,
    dedupKey: storedDedupKey,
    ...storedBody
  } = storedVacancy.data() ?? {};
  expect(storedSource).toBe('lever');
  expect(typeof storedDedupKey).toBe('string');
  const parsedStored = ingestedVacancySchema.safeParse(storedBody);
  expect(parsedStored.success).toBe(true);
  if (parsedStored.success) {
    expect(parsedStored.data.identity).toStrictEqual(leverObservation.identity);
    expect(parsedStored.data.content.application.destination).toStrictEqual({
      kind: 'employer_ats',
      url: 'https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef',
    });
  }

  const finalControl = await verifier.doc(controlPath).get();
  expect(finalControl.get('retainedCounts.lever')).toBe(1);
});

const allSources: readonly SourceKey[] = [
  'jobicy',
  'himalayas',
  'greenhouse',
  'ashby',
  'lever',
];

function fixtureExternalId(source: SourceKey, index: number): string {
  const id = String(1_000 + index);
  switch (source) {
    case 'jobicy':
      return id;
    case 'himalayas':
      return `https://himalayas.app/companies/acme/jobs/job-${id}`;
    case 'greenhouse':
      return `acme:${id}`;
    case 'ashby':
      return `acme:job-${id}`;
    case 'lever':
      return `acme-eu:job-${id}`;
  }
}

async function seedConsistentIngestionState(
  verifier: Firestore,
  counts: Partial<Record<SourceKey, number>>,
) {
  const retainedCounts: Record<SourceKey, number> = {
    jobicy: counts.jobicy ?? 0,
    himalayas: counts.himalayas ?? 0,
    greenhouse: counts.greenhouse ?? 0,
    ashby: counts.ashby ?? 0,
    lever: counts.lever ?? 0,
  };
  const emptyTrack = {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastUsefulPartialAt: null,
    consecutiveFailures: 0,
    lastErrorClass: null,
    retryNotBefore: null,
  };
  const batch = verifier.batch();
  batch.set(verifier.doc(controlPath), {
    datasetId,
    generation: 0,
    cleanup: { kind: 'clear' },
    lease: null,
    activeRunId: null,
    firstAdmittedRunId: null,
    retainedCounts,
    deletionGaps: {
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
      lever: false,
    },
    pilotFingerprint: null,
    admittedSlotMask: 0,
  });

  for (const source of allSources) {
    const count = retainedCounts[source];
    if (count > 0) {
      batch.set(verifier.doc(`ingestionSources/${source}`), {
        source,
        collection: { ...emptyTrack },
        status: { ...emptyTrack },
        consecutiveOperationalFailures: 0,
        blockedReason: null,
        suspensionReason: null,
        retryReceiptUncertain: null,
        statusApplication: { batch: null, recoveryRequired: false },
        lastPolicyFingerprint: null,
        retainedCount: count,
      });
    }
    for (let index = 0; index < count; index += 1) {
      const externalId = fixtureExternalId(source, index);
      const recordId = hashFixture([source, externalId]);
      batch.set(verifier.doc(`ingestionVacancies/${recordId}`), {
        source,
        identity: {
          source,
          externalId,
          recordId,
        },
      });
    }
  }
  await batch.commit();
}

it('reconciles retained counts with bounded count aggregations and low read reservations on acquireLease', async () => {
  const { repository, verifier, command } = openRepository();
  const totalVacancies = 25;
  await seedConsistentIngestionState(verifier, { jobicy: 15, lever: 10 });

  const acquired = await repository.acquireLease(firstToken);
  expect(acquired).toMatchObject({
    ok: true,
    lease: {
      datasetId,
      generation: 0,
      token: firstToken,
    },
  });

  expect(command.reservations).toHaveLength(1);
  const leaseReservation = command.reservations[0];
  expect(leaseReservation?.bucket).toBe('work');
  expect(leaseReservation?.bound.reads).toBeGreaterThan(0);
  expect(leaseReservation?.bound.reads).toBeLessThan(100);
  expect(command.reserved).toEqual({ reads: 0, writes: 0, deletes: 0 });
  // 1 control + 1 total count + 5 per-source counts + 5 source docs = 12 reads.
  expect(command.charged.reads).toBeLessThan(totalVacancies);
  expect(command.charged.reads).toBe(12);
});

it('refuses acquireLease with unusable_record when vacancy count drifts from retained counters', async () => {
  const { repository, verifier } = openRepository();
  await seedConsistentIngestionState(verifier, { jobicy: 2, lever: 1 });

  await verifier.doc(controlPath).update({ 'retainedCounts.lever': 0 });
  await expect(repository.acquireLease(firstToken)).resolves.toEqual({
    ok: false,
    reason: 'unusable_record',
  });

  await verifier.doc(controlPath).update({ 'retainedCounts.lever': 1 });
  await verifier.doc('ingestionSources/lever').update({ retainedCount: 2 });
  await expect(repository.acquireLease(firstToken)).resolves.toEqual({
    ok: false,
    reason: 'unusable_record',
  });

  await verifier.doc(controlPath).update({ 'retainedCounts.lever': 2 });
  await expect(repository.acquireLease(firstToken)).resolves.toEqual({
    ok: false,
    reason: 'unusable_record',
  });
});

it('refuses acquireLease with unusable_record when a vacancy has an unknown or missing source', async () => {
  const { repository, verifier } = openRepository();
  await seedConsistentIngestionState(verifier, { jobicy: 1 });

  const unknownSourceId = hashFixture(['unknown_board', 'orphan-1']);
  const unknownRef = verifier.doc(`ingestionVacancies/${unknownSourceId}`);
  await unknownRef.set({
    source: 'unknown_board',
    identity: {
      source: 'unknown_board',
      externalId: 'orphan-1',
      recordId: unknownSourceId,
    },
  });
  await expect(repository.acquireLease(firstToken)).resolves.toEqual({
    ok: false,
    reason: 'unusable_record',
  });
  await unknownRef.delete();

  const missingSourceId = hashFixture(['jobicy', 'orphan-missing-source']);
  const missingRef = verifier.doc(`ingestionVacancies/${missingSourceId}`);
  await missingRef.set({
    identity: {
      source: 'jobicy',
      externalId: 'orphan-missing-source',
      recordId: missingSourceId,
    },
  });
  await expect(repository.acquireLease(firstToken)).resolves.toEqual({
    ok: false,
    reason: 'unusable_record',
  });
});

it('charges transactional count aggregations accurately across retries during acquireLease', async () => {
  const { repository, verifier, command, faults } = openRepository();
  await seedConsistentIngestionState(verifier, { jobicy: 12, lever: 8 });
  faults.enable('abort_callback');

  const acquired = await repository.acquireLease(firstToken);
  expect(acquired).toMatchObject({
    ok: true,
    lease: {
      datasetId,
      generation: 0,
      token: firstToken,
    },
  });
  expect(faults.entries).toBe(2);

  expect(command.reservations).toHaveLength(1);
  const leaseReservation = command.reservations[0];
  expect(leaseReservation?.bound.reads).toBeGreaterThan(0);
  expect(leaseReservation?.bound.reads).toBeLessThan(100);
  expect(command.reserved).toEqual({ reads: 0, writes: 0, deletes: 0 });
  // Two transaction attempts * 12 reads per attempt = 24 reads.
  expect(command.charged.reads).toBe(24);
  expect(command.charged.reads).toBeLessThanOrEqual(
    leaseReservation?.bound.reads ?? 0,
  );
});
