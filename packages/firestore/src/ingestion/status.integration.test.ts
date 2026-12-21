import type { Firestore } from '@google-cloud/firestore';
import {
  deriveVisibility,
  type AvailabilityEvidence,
  type StatusMemberCheck,
} from '@job-scout/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionRepository,
  resetEmulatorDatabase,
  type Lease,
  type StatusBatchContext,
} from '../index.ts';
import { withFixtureTarget } from './test-fixtures/fixture-target.ts';
import {
  datasetId,
  firstRunId,
  fixtureObservation,
  instant,
  leaseToken,
  noFetched,
  runSeed,
  runningSource,
} from './test-fixtures/run-documents.ts';
import {
  fixtureCommand,
  transactionFaults,
} from './test-fixtures/transaction-io.ts';

const secondRunId = '74205ff7-b585-48dd-a320-d557e9d8fc77';
const secondToken = 'ef57933b-51f0-46f8-bf41-ec77307b5a77';
const first = fixtureObservation();
const second = fixtureObservation(firstRunId, '18');
const ids = [first.identity.recordId, second.identity.recordId];
const healthPath = 'ingestionSources/jobicy';
const unavailable = { batch: null, recoveryRequired: false };
let clients: { db: Firestore; verifier: Firestore } | undefined;

beforeEach(async () => {
  await withFixtureTarget(process.env, async (config) => {
    const db = createFirestore(config);
    const verifier = createFirestore(config);
    clients = { db, verifier };
    await checkFirestoreConnectivity(verifier);
    await resetEmulatorDatabase(config);
  });
});

afterEach(async () => {
  const active = clients;
  clients = undefined;
  if (active === undefined) {
    return;
  }
  await withFixtureTarget(process.env, async (config) => {
    try {
      await resetEmulatorDatabase(config);
    } finally {
      await Promise.all([active.db.terminate(), active.verifier.terminate()]);
    }
  });
});

function storage() {
  if (clients === undefined) {
    throw new Error('Expected verified fixture clients');
  }
  const { db, verifier } = clients;
  const clock = { now: instant };
  const faults = transactionFaults(db);
  const clocks = {
    now: () => clock.now,
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: fixtureCommand(),
  };
  return {
    repository: createIngestionRepository(db, clocks, faults.seam),
    replacement: () => createIngestionRepository(db, clocks),
    health: verifier.doc(healthPath),
    control: verifier.doc('ingestionControl/worker'),
    run: verifier.doc(`ingestionRuns/${firstRunId}`),
    vacancy: (id: string) => verifier.doc(`ingestionVacancies/${id}`),
    faults,
    clock,
  };
}

type Repository = ReturnType<typeof createIngestionRepository>;

async function start(
  repository: Repository,
  now = instant,
  runId = firstRunId,
  token = leaseToken,
) {
  const claim = await repository.acquireLease(token);
  expect(claim).toMatchObject({ ok: true });
  if (!claim.ok) {
    throw new Error(claim.reason);
  }
  expect(
    await repository.startRun(claim.lease, runSeed(runId, now)),
  ).toMatchObject({ kind: 'started' });
  return claim.lease;
}

function statusReservation(
  lease: Lease,
  runId: string,
  requestedRecordIds: readonly string[],
  sequence: number,
  requestOrdinal = 0,
) {
  const batchId = { runId, source: 'jobicy' as const, requestOrdinal };
  const context: StatusBatchContext = { lease, batchId, requestedRecordIds };
  const input = {
    ...batchId,
    lease,
    sequence,
    phase: 'status' as const,
    attemptNumber: 1 as const,
    maxBodyBytes: 128,
    statusMemberCount: requestedRecordIds.length,
  };
  return { input, context, batchId };
}

async function receipt(
  repository: Repository,
  reservation: ReturnType<typeof statusReservation>,
) {
  const { input, context } = reservation;
  const reserved = await repository.reserveAttempt(input, context);
  expect(reserved).toMatchObject({ ok: true });
  if (!reserved.ok) {
    throw new Error(reserved.reason);
  }
  expect(
    await repository.commitAttemptReceipt({
      lease: input.lease,
      attemptId: reserved.attemptId,
      sequence: input.sequence + 1,
      receipt: {
        outcome: 'json_body',
        failure: null,
        status: 200,
        bytesRead: 4,
        retryNotBefore: null,
      },
    }),
  ).toMatchObject({ kind: 'committed' });
}

async function retained(
  repository: Repository,
  observations = [first, second],
) {
  const lease = await start(repository);
  expect(
    await repository.commitObservations({
      lease,
      runId: firstRunId,
      source: 'jobicy',
      sequence: 0,
      observations,
      fetchedDelta: noFetched,
    }),
  ).toMatchObject({
    kind: 'committed',
    delta: { committed: { newRecords: observations.length } },
  });
  return lease;
}

function check(
  recordId: string,
  state: 'open' | 'closed' | 'unknown' = 'open',
  providerCheckedAt = instant,
  checkedAt = instant,
): StatusMemberCheck {
  const reasons = {
    open: 'jobicy_active',
    closed: 'jobicy_closed',
    unknown: 'jobicy_unknown',
  } as const;
  return {
    recordId,
    kind: 'evidence',
    evidence: { state, reason: reasons[state], checkedAt, providerCheckedAt },
  };
}

it('ages availability from provider time and preserves history on replay or uncertainty', async () => {
  const { repository, health, vacancy, clock } = storage();
  const lease = await retained(repository);
  const recordId = first.identity.recordId;
  const original = await vacancy(recordId).get();
  const policy = runningSource.effectiveSettings.snapshot?.policy;
  if (policy === undefined || policy === null) {
    throw new Error('Expected fixture policy');
  }
  const advance = async (ordinal: number, firstCheck: StatusMemberCheck) => {
    const sequence = 1 + ordinal * 3;
    const batch = statusReservation(
      lease,
      firstRunId,
      [recordId],
      sequence,
      ordinal,
    );
    await receipt(repository, batch);
    expect(
      await repository.commitStatus({
        lease,
        batchId: batch.batchId,
        sequence: sequence + 2,
        checks: [firstCheck],
      }),
    ).toMatchObject({ kind: 'committed' });
    expect((await health.get()).get('statusApplication')).toEqual(unavailable);
    return vacancy(recordId).get();
  };
  const confirmed = await advance(0, check(recordId));
  clock.now = '2026-11-30T10:01:00.000Z';
  const cached = await advance(1, check(recordId, 'open', instant, clock.now));
  const evidence = {
    state: 'open',
    reason: 'jobicy_active',
    checkedAt: instant,
    providerCheckedAt: instant,
  } satisfies AvailabilityEvidence;
  expect(confirmed.get('availability')).toEqual(evidence);
  expect(cached.get('availability')).toEqual(evidence);
  const record = {
    availability: evidence,
    expiresAt: null,
    statusPendingReason: null,
  };
  expect(
    deriveVisibility(record, '2026-12-01T09:59:59.999Z', policy, unavailable),
  ).toEqual({ visibility: 'active', freshness: 'fresh' });
  expect(
    deriveVisibility(record, '2026-12-01T10:00:00.000Z', policy, unavailable),
  ).toEqual({ visibility: 'unconfirmed', freshness: 'stale' });
  const contradictory = await advance(
    2,
    check(recordId, 'closed', instant, clock.now),
  );
  expect(contradictory.get('availability')).toEqual(evidence);
  expect(contradictory.get('statusPendingReason')).toEqual(expect.any(String));
  const older = await advance(
    3,
    check(recordId, 'closed', '2026-11-30T09:59:59.000Z', clock.now),
  );
  expect(older.get('availability')).toEqual(evidence);
  const closed = await advance(
    4,
    check(recordId, 'closed', clock.now, clock.now),
  );
  expect(closed.get('availability.state')).toBe('closed');
  clock.now = '2026-11-30T10:02:00.000Z';
  const reopened = await advance(
    5,
    check(recordId, 'open', clock.now, clock.now),
  );
  expect(reopened.get('availability.state')).toBe('open');
  for (const field of [
    'identity',
    'firstSeenAt',
    'firstRunId',
    'firstPublishedAt',
    'noveltyEvidence',
  ]) {
    expect(reopened.get(field)).toEqual(original.get(field));
  }
  expect(
    await repository.commitObservations({
      lease,
      runId: firstRunId,
      source: 'jobicy',
      sequence: 19,
      observations: [],
      fetchedDelta: { ...noFetched, pages: 1 },
    }),
  ).toMatchObject({ kind: 'committed' });
  const failedFeed = await repository.reserveAttempt({
    lease,
    runId: firstRunId,
    source: 'jobicy',
    sequence: 20,
    requestOrdinal: 6,
    attemptNumber: 1,
    maxBodyBytes: 128,
    phase: 'feed',
    statusMemberCount: null,
  });
  if (!failedFeed.ok) {
    throw new Error(failedFeed.reason);
  }
  expect(
    await repository.commitAttemptReceipt({
      lease,
      attemptId: failedFeed.attemptId,
      sequence: 21,
      receipt: {
        outcome: 'http_error',
        failure: null,
        status: 500,
        bytesRead: 4,
        retryNotBefore: null,
      },
    }),
  ).toMatchObject({ kind: 'committed' });
  const afterFeed = await vacancy(recordId).get();
  expect(afterFeed.get('availability')).toEqual(reopened.get('availability'));
  expect(afterFeed.get('firstSeenAt')).toEqual(original.get('firstSeenAt'));
});

it('recovers interrupted status application only after full retained-set verification', async () => {
  const { repository, replacement, health, clock, vacancy } = storage();
  const lease = await retained(repository);
  const batch = statusReservation(lease, firstRunId, ids, 1);
  await receipt(repository, batch);
  const apply = {
    lease,
    batchId: batch.batchId,
    sequence: 3,
    checks: [check(first.identity.recordId)],
  };
  expect(
    await repository.commitStatus({
      ...apply,
      checks: [check(second.identity.recordId)],
    }),
  ).toMatchObject({ kind: 'refused' });
  const firstCommit = await repository.commitStatus(apply);
  expect(firstCommit).toMatchObject({
    kind: 'committed',
    delta: { appliedCount: 1 },
  });
  if (firstCommit.kind !== 'committed') {
    throw new Error('Expected committed first slice');
  }
  expect(await repository.commitStatus(apply)).toEqual({
    kind: 'replayed',
    delta: firstCommit.delta,
  });
  expect(
    await repository.commitStatus({
      ...apply,
      checks: [check(first.identity.recordId, 'closed')],
    }),
  ).toMatchObject({ kind: 'refused' });
  for (const checks of [
    [check(first.identity.recordId)],
    [check('c'.repeat(64))],
    [],
  ]) {
    expect(
      await repository.commitStatus({ ...apply, sequence: 4, checks }),
    ).toMatchObject({ kind: 'refused' });
  }
  expect((await health.get()).get('statusApplication.batch.appliedCount')).toBe(
    1,
  );

  clock.now = lease.expiresAt;
  const next = replacement();
  const nextLease = await start(next, clock.now, secondRunId, secondToken);
  const last = {
    ...apply,
    sequence: 4,
    checks: [check(second.identity.recordId)],
  };
  expect(await repository.commitStatus(last)).toMatchObject({
    kind: 'refused',
  });
  expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
    true,
  );
  expect(
    (await vacancy(first.identity.recordId).get()).get('availability.state'),
  ).toBe('open');
  const recovery = {
    lease: nextLease,
    source: 'jobicy' as const,
    runId: secondRunId,
  };
  expect(
    await next.finishStatusRecovery({
      ...recovery,
      coveredIds: [first.identity.recordId],
    }),
  ).toMatchObject({ kind: 'pending' });

  const sweep = statusReservation(nextLease, secondRunId, ids, 0);
  await receipt(next, sweep);
  expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
    true,
  );
  const unknown = check(
    first.identity.recordId,
    'unknown',
    clock.now,
    clock.now,
  );
  expect(
    await next.commitStatus({
      lease: nextLease,
      batchId: sweep.batchId,
      sequence: 2,
      checks: [unknown],
    }),
  ).toMatchObject({ kind: 'committed' });
  const final = {
    lease: nextLease,
    batchId: sweep.batchId,
    sequence: 3,
    checks: [check(second.identity.recordId, 'open', clock.now, clock.now)],
  };
  expect(await next.commitStatus(final)).toMatchObject({
    kind: 'committed',
    delta: { appliedCount: 1 },
  });
  expect(await next.commitStatus(final)).toMatchObject({
    kind: 'replayed',
    delta: { appliedCount: 1 },
  });
  expect((await health.get()).get('statusApplication')).toEqual({
    batch: null,
    recoveryRequired: true,
  });
  expect(
    await next.finishStatusRecovery({ ...recovery, coveredIds: ids }),
  ).toMatchObject({ kind: 'confirmed' });
  expect((await health.get()).get('statusApplication')).toEqual(unavailable);
});

it.each([
  'reserve feed',
  'write new vacancy',
  'claim the full set before applying status',
  'reserve a batch containing an unrelated ID',
  'reserve a bounded batch of the retained set',
] as const)(
  'restricts recovery after a committed receipt: %s',
  async (action) => {
    const { repository, replacement, health, clock } = storage();
    const lease = await retained(repository);
    const batch = statusReservation(lease, firstRunId, ids, 1);
    await receipt(repository, batch);
    clock.now = lease.expiresAt;
    const next = replacement();
    const nextLease = await start(next, clock.now, secondRunId, secondToken);
    expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
      true,
    );
    const sweep = statusReservation(
      nextLease,
      secondRunId,
      [first.identity.recordId],
      0,
    );
    if (action === 'reserve feed') {
      expect(
        await next.reserveAttempt({
          ...sweep.input,
          phase: 'feed',
          statusMemberCount: null,
        }),
      ).toMatchObject({ ok: false });
    } else if (action === 'write new vacancy') {
      expect(
        await next.commitObservations({
          lease: nextLease,
          runId: secondRunId,
          source: 'jobicy',
          sequence: 0,
          observations: [fixtureObservation(secondRunId, '19')],
          fetchedDelta: noFetched,
        }),
      ).toMatchObject({ kind: 'refused' });
    } else if (action === 'claim the full set before applying status') {
      expect(
        await next.finishStatusRecovery({
          lease: nextLease,
          source: 'jobicy',
          runId: secondRunId,
          coveredIds: ids,
        }),
      ).toMatchObject({ kind: 'pending' });
      expect(
        (await health.get()).get('statusApplication.recoveryRequired'),
      ).toBe(true);
    } else if (action === 'reserve a batch containing an unrelated ID') {
      const unrelatedId = fixtureObservation(secondRunId, '19').identity
        .recordId;
      const mixed = statusReservation(
        nextLease,
        secondRunId,
        [first.identity.recordId, unrelatedId],
        0,
      );
      expect(
        await next.reserveAttempt(mixed.input, mixed.context),
      ).toMatchObject({ ok: false });
    } else {
      expect(
        await next.reserveAttempt(sweep.input, sweep.context),
      ).toMatchObject({ ok: true });
      expect(
        (await health.get()).get('statusApplication.recoveryRequired'),
      ).toBe(true);
    }
  },
);

it('credits a removed retained member only after its removal is verified', async () => {
  const { repository, replacement, health, control, vacancy, clock } =
    storage();
  const lease = await retained(repository);
  await receipt(repository, statusReservation(lease, firstRunId, ids, 1));
  clock.now = lease.expiresAt;
  const next = replacement();
  const nextLease = await start(next, clock.now, secondRunId, secondToken);
  const sweep = statusReservation(
    nextLease,
    secondRunId,
    [first.identity.recordId],
    0,
  );
  await receipt(next, sweep);
  expect(
    await next.commitStatus({
      lease: nextLease,
      batchId: sweep.batchId,
      sequence: 2,
      checks: [check(first.identity.recordId, 'unknown', clock.now, clock.now)],
    }),
  ).toMatchObject({ kind: 'committed', delta: { appliedCount: 1 } });
  const recovery = {
    lease: nextLease,
    source: 'jobicy' as const,
    runId: secondRunId,
    coveredIds: ids,
  };
  const member = vacancy(second.identity.recordId);
  expect((await member.get()).exists).toBe(true);
  expect(await next.finishStatusRecovery(recovery)).toMatchObject({
    kind: 'pending',
  });

  // Model an incomplete cleanup: the document is gone but retained accounting
  // still includes it. A missing document alone is insufficient proof.
  await member.delete();
  expect((await member.get()).exists).toBe(false);
  expect((await health.get()).get('retainedCount')).toBe(2);
  expect((await control.get()).get('retainedCounts.jobicy')).toBe(2);
  expect((await next.finishStatusRecovery(recovery)).kind).not.toBe(
    'confirmed',
  );
  expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
    true,
  );

  // Use the fixture client to model the durable state after reconciled cleanup.
  const cleanup = control.firestore.batch();
  cleanup.delete(member);
  cleanup.update(health, { retainedCount: 1 });
  cleanup.update(control, { 'retainedCounts.jobicy': 1 });
  await cleanup.commit();
  expect(await next.finishStatusRecovery(recovery)).toMatchObject({
    kind: 'confirmed',
  });
  expect((await health.get()).get('statusApplication')).toEqual(unavailable);
});

it.each([
  {
    fault: 'fail_one_commit',
    readback: true,
    entries: 2,
    result: 'committed',
    durable: true,
  },
  {
    fault: 'lose_ack',
    readback: true,
    entries: 1,
    result: 'replayed',
    durable: true,
  },
  {
    fault: 'fail_one_commit',
    readback: false,
    entries: 1,
    result: 'uncertain',
    durable: false,
  },
  {
    fault: 'lose_ack',
    readback: false,
    entries: 1,
    result: 'uncertain',
    durable: true,
  },
] as const)(
  'reconciles lost status commit within the shared transaction ceiling',
  async ({ fault, readback, entries, result, durable }) => {
    const { repository, health, vacancy, faults, run } = storage();
    const lease = await retained(repository);
    const id = first.identity.recordId;
    const batch = statusReservation(lease, firstRunId, [id], 1);
    await receipt(repository, batch);
    const priorEntries = faults.entries;
    faults.enable(fault);
    if (!readback) {
      faults.makeReadbackUnavailable();
    }
    const committed = await repository.commitStatus({
      lease,
      batchId: batch.batchId,
      sequence: 3,
      checks: [check(id)],
    });
    expect(faults.entries - priorEntries).toBe(entries);
    expect(committed.kind).toBe(result);
    if (committed.kind === 'committed' || committed.kind === 'replayed') {
      expect(committed.delta).toMatchObject({
        appliedCount: 1,
        pendingCount: 0,
      });
    }
    expect((await health.get()).get('statusApplication.batch')).toEqual(
      durable ? null : { id: batch.batchId, memberCount: 1, appliedCount: 0 },
    );
    expect((await vacancy(id).get()).get('availability.state')).toBe(
      durable ? 'open' : 'unknown',
    );
    expect((await run.get()).get('sources')).toMatchObject([
      { openChecks: durable ? 1 : 0, statusAttempts: 1, statusBytes: 4 },
    ]);
  },
);

it('keeps recovery required after a durable pending result for a retained member', async () => {
  const { repository, replacement, health, clock } = storage();
  const lease = await retained(repository);
  await receipt(repository, statusReservation(lease, firstRunId, ids, 1));
  clock.now = lease.expiresAt;
  const next = replacement();
  const nextLease = await start(next, clock.now, secondRunId, secondToken);
  const sweep = statusReservation(nextLease, secondRunId, ids, 0);
  await receipt(next, sweep);
  expect(
    await next.commitStatus({
      lease: nextLease,
      batchId: sweep.batchId,
      sequence: 2,
      checks: [
        check(first.identity.recordId, 'unknown', clock.now, clock.now),
        {
          recordId: second.identity.recordId,
          kind: 'pending',
          reason: 'transport',
        },
      ],
    }),
  ).toMatchObject({ kind: 'committed', delta: { pendingCount: 1 } });
  expect(
    await next.finishStatusRecovery({
      lease: nextLease,
      source: 'jobicy',
      runId: secondRunId,
      coveredIds: ids,
    }),
  ).toMatchObject({ kind: 'pending' });
  expect((await health.get()).get('statusApplication')).toEqual({
    batch: null,
    recoveryRequired: true,
  });
});

it('withholds success from a fenced-out caller after the final status chunk physically commits', async () => {
  const { repository, replacement, health, vacancy, faults, clock } = storage();
  const lease = await retained(repository);
  const id = first.identity.recordId;
  const batch = statusReservation(lease, firstRunId, [id], 1);
  await receipt(repository, batch);
  const committed = Promise.withResolvers<'physically committed'>();
  const release = Promise.withResolvers<'release'>();
  const priorEntries = faults.entries;
  faults.holdAfterCommit(async () => {
    committed.resolve('physically committed');
    await release.promise;
  });
  faults.enable('abort_callback', 'lose_ack');
  faults.makeReadbackUnavailable();
  const late = Promise.resolve().then(() =>
    repository.commitStatus({
      lease,
      batchId: batch.batchId,
      sequence: 3,
      checks: [check(id)],
    }),
  );
  const outcome = Promise.allSettled([late]);
  try {
    expect(
      await Promise.race([
        committed.promise,
        late.then(() => 'caller settled'),
      ]),
    ).toBe('physically committed');
    expect((await health.get()).get('statusApplication')).toEqual(unavailable);
    expect((await vacancy(id).get()).get('availability.state')).toBe('open');
    clock.now = lease.expiresAt;
    expect(await replacement().acquireLease(secondToken)).toMatchObject({
      ok: true,
    });
  } finally {
    release.resolve('release');
    await outcome;
  }
  expect(await late).toMatchObject({ kind: 'uncertain' });
  expect(faults.entries - priorEntries).toBe(2);
  expect((await health.get()).get('statusApplication')).toEqual(unavailable);
});

it.each(['provably unsent', 'possibly dispatched'] as const)(
  'handles takeover of a %s reservation before application',
  async (boundary) => {
    const { repository, replacement, health, vacancy, clock } = storage();
    const lease = await retained(repository);
    const id = first.identity.recordId;
    const initial = statusReservation(lease, firstRunId, [id], 1);
    await receipt(repository, initial);
    expect(
      await repository.commitStatus({
        lease,
        batchId: initial.batchId,
        sequence: 3,
        checks: [check(id)],
      }),
    ).toMatchObject({ kind: 'committed' });
    const next = statusReservation(lease, firstRunId, [id], 4, 1);
    const reserved = await repository.reserveAttempt(next.input, next.context);
    if (!reserved.ok) {
      throw new Error(reserved.reason);
    }
    if (boundary === 'provably unsent') {
      expect(
        await repository.commitAttemptReceipt({
          lease,
          attemptId: reserved.attemptId,
          sequence: 5,
          receipt: {
            outcome: 'not_dispatched',
            failure: 'admission_refused',
            status: null,
            bytesRead: 0,
            retryNotBefore: null,
          },
        }),
      ).toMatchObject({ kind: 'committed' });
    } else {
      expect(
        await repository.checkAttemptAdmission({
          lease,
          attemptId: reserved.attemptId,
          deadlineMs: 4_000,
        }),
      ).toEqual({ ok: true });
    }
    clock.now = lease.expiresAt;
    expect(await replacement().acquireLease(secondToken)).toMatchObject({
      ok: true,
    });
    expect((await vacancy(id).get()).get('availability.state')).toBe('open');
    expect((await health.get()).get('statusApplication.recoveryRequired')).toBe(
      boundary === 'possibly dispatched',
    );
  },
);

it('advances a definitively attempted prefix without aging an unsent or deferred member', async () => {
  const { repository, replacement } = storage();
  const deferred = fixtureObservation(firstRunId, '19');
  const lease = await retained(repository, [first, second, deferred]);
  const attemptedId = first.identity.recordId;
  const attempted = statusReservation(lease, firstRunId, [attemptedId], 1);
  const failure = await repository.reserveAttempt(
    attempted.input,
    attempted.context,
  );
  if (!failure.ok) {
    throw new Error(failure.reason);
  }
  expect(
    await repository.commitAttemptReceipt({
      lease,
      attemptId: failure.attemptId,
      sequence: 2,
      receipt: {
        outcome: 'http_error',
        failure: null,
        status: 500,
        bytesRead: 4,
        retryNotBefore: null,
      },
    }),
  ).toMatchObject({ kind: 'committed' });
  expect(
    await repository.commitStatus({
      lease,
      batchId: attempted.batchId,
      sequence: 3,
      checks: [{ recordId: attemptedId, kind: 'pending', reason: 'transport' }],
    }),
  ).toMatchObject({ kind: 'committed', delta: { pendingCount: 1 } });

  const unsent = statusReservation(
    lease,
    firstRunId,
    [second.identity.recordId],
    4,
    1,
  );
  const reservation = await repository.reserveAttempt(
    unsent.input,
    unsent.context,
  );
  if (!reservation.ok) {
    throw new Error(reservation.reason);
  }
  expect(
    await repository.commitAttemptReceipt({
      lease,
      attemptId: reservation.attemptId,
      sequence: 5,
      receipt: {
        outcome: 'not_dispatched',
        failure: 'admission_refused',
        status: null,
        bytesRead: 0,
        retryNotBefore: null,
      },
    }),
  ).toMatchObject({ kind: 'committed' });

  const candidates = await replacement().listStatusCandidates('jobicy');
  expect(candidates).toHaveLength(3);
  expect(candidates).toEqual(
    expect.arrayContaining([
      {
        identity: first.identity,
        firstSeenAt: instant,
        lastStatusAttemptAt: instant,
      },
      {
        identity: second.identity,
        firstSeenAt: instant,
        lastStatusAttemptAt: null,
      },
      {
        identity: deferred.identity,
        firstSeenAt: instant,
        lastStatusAttemptAt: null,
      },
    ]),
  );
});
