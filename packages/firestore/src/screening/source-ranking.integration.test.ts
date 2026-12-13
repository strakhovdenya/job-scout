import { randomUUID } from 'node:crypto';
import {
  canonicalIngestionJson,
  rankingInputContribution,
  type RankingProof,
} from '@job-scout/core';
import { expect, it } from 'vitest';
import type {
  ScreeningLease,
  SourceRankingAuthority,
  SourceRankingRepository,
} from '../index.ts';
import {
  confirmed,
  storageFixture,
} from './test-fixtures/source-ranking/emulator.ts';
import {
  authorityStore,
  maintenanceBudget,
  responded,
  result,
  usage,
} from './test-fixtures/source-ranking/records.ts';

type Store = Awaited<ReturnType<typeof storageFixture>>;
type Subject = Awaited<ReturnType<Store['ingest']>>;
const noMaintenance = { reads: 0, writes: 0, deletes: 0 };

function register(
  repository: SourceRankingRepository,
  lease: ScreeningLease,
  subject: Subject,
  expected: SourceRankingAuthority,
  budget = maintenanceBudget,
) {
  const { identity, schemaVersion, rankingInputText } = subject.input;
  return repository.register({
    identity,
    schemaVersion,
    rankingInputText,
    lease,
    expected,
    operationId: randomUUID(),
    maintenanceBudget: budget,
  });
}

function requiredKey(proof: RankingProof, field: 'attemptId' | 'workKey') {
  const key = proof[field];
  if (key === undefined) {
    throw new Error('Expected the durable ' + field);
  }
  return key;
}

async function reserve(
  env: Store,
  repository: SourceRankingRepository,
  lease: ScreeningLease,
  subject: Subject,
  expected: SourceRankingAuthority,
) {
  const { identity, schemaVersion, request } = subject.input;
  const authority = {
    participant: { identity, localId: 'p1' },
    request,
    schemaVersion,
    lease,
    expected,
    scopeId: env.scopeId,
    ledgerGeneration: env.ledgerGeneration,
  } as const;
  const reserved = confirmed(
    await repository.reserve({
      ...authority,
      operationId: randomUUID(),
      charge: env.charge,
    }),
  );
  return {
    ...authority,
    attemptId: requiredKey(reserved, 'attemptId'),
    expectedCharge: env.charge,
  };
}

async function authorize(
  repository: SourceRankingRepository,
  attempt: Awaited<ReturnType<typeof reserve>>,
  now: number,
) {
  const { scopeId, ledgerGeneration, ...binding } = attempt;
  const authorized = await repository.authorize({
    ...binding,
    operationId: randomUUID(),
    deadlineMs: now + 30_000,
  });
  if (authorized.kind !== 'confirmed') {
    return false;
  }
  expect(authorized.value.attemptId).toBe(attempt.attemptId);
  return repository.confirm({
    ...binding,
    scopeId,
    ledgerGeneration,
    deadlineMs: now + 30_000,
  });
}

function settlement(attempt: Awaited<ReturnType<typeof reserve>>) {
  const { participant, request, schemaVersion, lease, expected, attemptId } =
    attempt;
  return {
    participant,
    request,
    schemaVersion,
    lease,
    expected,
    attemptId,
    operationId: randomUUID(),
    receipt: responded(attemptId),
    observation: {
      expectedId: 'p1',
      attributable: true,
      rawScore: result.score,
      disposition: 'valid',
      result,
    },
  } as const;
}

async function independentDebit(
  env: Store,
  id: string,
  remainingRequests: number,
) {
  const stored = await env.attempt(id);
  expect(stored.state).toBe('settled');
  expect(stored.receipt?.receiptDigest).toBe(responded(id).receiptDigest);
  expect(stored.metering?.effectiveDebit).toEqual(usage);
  expect(
    (await env.meter())?.meters.find(({ unit }) => unit === 'requests')
      ?.remaining,
  ).toBe(remainingRequests);
}

it('validates successive source revisions and an unapplied status receipt in the fixture store', async () => {
  const env = await storageFixture();
  const first = await env.ingest('17', 'Platform Engineer');
  const second = await env.ingest('17', 'Distributed Systems Engineer', {
    sourceUpdatedAt: '2026-11-30T09:00:00.000Z',
  });
  const third = await env.ingest('17', 'Infrastructure Automation Engineer', {
    sourceUpdatedAt: '2026-11-30T09:01:00.000Z',
  });
  expect([
    first.record.revision,
    second.record.revision,
    third.record.revision,
  ]).toEqual([1, 2, 3]);
  expect([second.record.changeFields, third.record.changeFields]).toEqual([
    ['title'],
    ['title'],
  ]);
  expect(
    new Set([
      first.input.identity.inputSha256,
      second.input.identity.inputSha256,
      third.input.identity.inputSha256,
    ]).size,
  ).toBe(3);
  expect(third.record.firstSeenAt).toBe(first.record.firstSeenAt);
  const active = await env.apply(third);
  expect(Date.parse(active.providerCheckedAt)).toBeLessThan(
    Date.parse(active.receivedAt),
  );
  expect(Date.parse(active.receivedAt)).toBe(env.utcNow());
  await env.startPendingStatus(third);
});

it('enumerates a retained view through an independent repository after the first slice', async () => {
  const env = await storageFixture();
  const first = await env.ingest('18');
  const second = await env.ingest('19');
  const third = await env.ingest('17');
  const selection = { deadlineMs: env.now() + 10_000, limit: 1, maxReads: 4 };
  const initial = await env.open().select({ ...selection, continuation: null });
  expect(initial.members).toHaveLength(1);
  expect(initial.omitted).toBe(true);
  expect(initial.continuation).not.toBeNull();
  const resumed = await env.open().select({
    ...selection,
    continuation: initial.continuation,
    limit: 3,
  });
  expect(resumed.continuation).toBeNull();
  expect(resumed.omitted).toBe(false);
  const selectedIds = [...initial.members, ...resumed.members].map(
    ({ identity }) => identity.recordId,
  );
  expect(selectedIds.toSorted()).toEqual(
    [first, second, third]
      .map(({ record }) => record.identity.recordId)
      .toSorted(),
  );
});

it.each([
  'before-authorization',
  'pending-application',
  'after-start',
  'readback',
  'uncertain',
] as const)(
  'fences changed source authority and reconciles settlement conservatively (%s)',
  async (phase) => {
    const env = await storageFixture();
    const subject = await env.ingest();
    const expected = await env.apply(subject);
    const repository = env.open(true);
    const lease = await env.acquire(repository, phase);
    const workKey = requiredKey(
      confirmed(await register(repository, lease, subject, expected)),
      'workKey',
    );
    const attempt = await reserve(env, repository, lease, subject, expected);
    const starts: string[] = [];
    async function start() {
      if (await authorize(repository, attempt, env.now())) {
        starts.push(attempt.attemptId);
      }
    }
    const work = env.verifier.collection('screeningWork').doc(workKey);
    const captured = await repository.readAuthority(expected.member);
    expect(captured).toEqual(expected);

    if (phase === 'before-authorization' || phase === 'pending-application') {
      if (phase === 'pending-application') {
        await env.startPendingStatus(subject);
      } else {
        await env.apply(subject, 'unavailable');
      }
      await start();
      expect(starts).toEqual([]);
      expect((await env.attempt(attempt.attemptId)).state).not.toBe(
        'authorized',
      );
      expect((await work.get()).get('accepted')).toBeNull();
      return;
    }

    const authorityPaths = [
      subject.source.path,
      'ingestionSources/jobicy',
      authorityStore.reference(env.verifier, subject.record.identity).path,
    ];
    const beforeAuthorization = env.transactions.length;
    await start();
    expect(starts).toEqual([attempt.attemptId]);
    expect(
      env.transactions
        .slice(beforeAuthorization)
        .some(
          ({ reads, writes }) =>
            writes > 0 && authorityPaths.every((path) => reads.includes(path)),
        ),
    ).toBe(true);
    // Transport starts only after confirmation and holds the response until
    // the independent authority writer has committed the scripted transition.
    const response = Promise.withResolvers<ReturnType<typeof settlement>>();
    const outcome = response.promise.then((receipt) =>
      repository.settle(receipt),
    );
    if (phase === 'after-start') {
      await env.apply(subject, 'unavailable');
    }
    if (phase === 'readback' || phase === 'uncertain') {
      env.faults.enable('lose_ack');
    }
    if (phase === 'uncertain') {
      env.faults.makeReadbackUnavailable();
    }
    const proof = settlement(attempt);
    const beforeSettlement = env.transactions.length;
    response.resolve(proof);
    const observed = await outcome;
    expect(
      env.transactions
        .slice(beforeSettlement)
        .some(
          ({ reads, writes }) =>
            writes > 0 && authorityPaths.every((path) => reads.includes(path)),
        ),
    ).toBe(true);
    if (phase === 'uncertain') {
      expect(observed).toEqual({ kind: 'uncertain' });
      expect(await repository.screening.readAllowance(env.scopeId)).toBeNull();
    } else {
      expect(confirmed(observed).attemptId).toBe(attempt.attemptId);
    }
    await independentDebit(env, attempt.attemptId, 3);
    if (phase === 'after-start') {
      expect((await work.get()).get('accepted')).toBeNull();
      expect((await repository.settle(proof)).kind).toBe('confirmed');
      expect((await work.get()).get('accepted')).toBeNull();
    }
    if (phase === 'readback') {
      expect(
        env.faults.readPaths.some((path) =>
          path.startsWith('screeningOperations/'),
        ),
      ).toBe(true);
      expect((await work.get()).get('accepted')).toEqual({
        attemptId: attempt.attemptId,
        score: result.score,
      });
      const current = await env.open().readCurrent({
        schemaVersion: subject.input.schemaVersion,
        identity: subject.input.identity,
        expected,
      });
      expect(current?.applicability?.current).toEqual(expected.member);
      await env.apply(subject, 'unavailable');
      await repository.settle(proof);
    }
    if (phase !== 'uncertain') {
      const actual = await env.open().readCurrent({
        schemaVersion: subject.input.schemaVersion,
        identity: subject.input.identity,
        expected,
      });
      expect(actual?.applicability ?? null).toBeNull();
    }
  },
  60_000,
);

it('defers a third analysis until predecessor retirement is verified', async () => {
  const env = await storageFixture();
  const first = await env.ingest('17', 'Platform Engineer');
  const firstStatus = await env.apply(first);
  const repository = env.open();
  const lease = await env.acquire(repository, 'capacity');
  const firstKey = requiredKey(
    confirmed(await register(repository, lease, first, firstStatus)),
    'workKey',
  );
  const firstAttempt = await reserve(
    env,
    repository,
    lease,
    first,
    firstStatus,
  );
  expect(await authorize(repository, firstAttempt, env.now())).toBe(true);
  confirmed(await repository.settle(settlement(firstAttempt)));
  await independentDebit(env, firstAttempt.attemptId, 3);

  const second = await env.ingest('17', 'Distributed Systems Engineer', {
    sourceUpdatedAt: '2026-11-30T09:00:00.000Z',
  });
  const secondStatus = await env.apply(second);
  const secondKey = requiredKey(
    confirmed(
      await register(repository, lease, second, secondStatus, noMaintenance),
    ),
    'workKey',
  );
  const third = await env.ingest('17', 'Infrastructure Automation Engineer', {
    sourceUpdatedAt: '2026-11-30T09:01:00.000Z',
  });
  const thirdStatus = await env.apply(third);
  expect([
    first.record.revision,
    second.record.revision,
    third.record.revision,
  ]).toEqual([1, 2, 3]);
  expect(
    new Set([
      first.input.identity.inputSha256,
      second.input.identity.inputSha256,
      third.input.identity.inputSha256,
    ]).size,
  ).toBe(3);

  const refused = await register(
    repository,
    lease,
    third,
    thirdStatus,
    noMaintenance,
  );
  expect(refused.kind).toBe('refused');
  const inventory = await repository.inventory(
    first.record.identity,
    maintenanceBudget.reads,
  );
  expect(inventory?.workKeys.toSorted()).toEqual(
    [firstKey, secondKey].toSorted(),
  );
  expect(inventory?.attemptIds).toEqual([firstAttempt.attemptId]);
  expect(
    await repository.readCurrent({
      schemaVersion: third.input.schemaVersion,
      identity: third.input.identity,
      expected: thirdStatus,
    }),
  ).toBeNull();
  await independentDebit(env, firstAttempt.attemptId, 3);

  const admitted = confirmed(
    await register(repository, lease, third, thirdStatus),
  );
  const successorKey = requiredKey(admitted, 'workKey');
  const after = await repository.inventory(
    first.record.identity,
    maintenanceBudget.reads,
  );
  expect(after?.workKeys).toContain(successorKey);
  expect(after?.workKeys.length).toBeLessThanOrEqual(2);
  expect(
    (await env.verifier.collection('screeningWork').doc(firstKey).get()).exists,
  ).toBe(false);
}, 60_000);

it('suppresses and erases due ranking derivatives without releasing liability', async () => {
  const env = await storageFixture();
  const first = await env.ingest();
  const unaffected = await env.ingest('18', 'Independent Test Engineer');
  const firstStatus = await env.apply(first);
  const repository = env.open(true);
  const lease = await env.acquire(repository, 'cleanup');
  const historical = confirmed(
    await repository.screening.registerWork({
      lease,
      operationId: 'independent-historical-rank-registration',
      schemaVersion: unaffected.input.schemaVersion,
      identity: {
        ...unaffected.input.identity,
        campaignId: 'historical-synthetic-ranking',
        caseId: 'unrelated-synthetic-case',
      },
      rankingInputText: unaffected.input.rankingInputText,
    }),
  );
  const unrelatedWork = env.verifier
    .collection('screeningWork')
    .doc(requiredKey(historical, 'workKey'));
  const historicalBytes = canonicalIngestionJson(
    (await unrelatedWork.get()).data(),
  );
  const firstKey = requiredKey(
    confirmed(await register(repository, lease, first, firstStatus)),
    'workKey',
  );
  const firstAttempt = await reserve(
    env,
    repository,
    lease,
    first,
    firstStatus,
  );
  expect(await authorize(repository, firstAttempt, env.now())).toBe(true);
  confirmed(await repository.settle(settlement(firstAttempt)));
  const latest = await env.ingest('17', 'Synthetic Systems Engineer', {
    sourceUpdatedAt: '2026-11-30T09:02:00.000Z',
  });
  const latestStatus = await env.apply(latest);
  const secondKey = requiredKey(
    confirmed(
      await register(repository, lease, latest, latestStatus, noMaintenance),
    ),
    'workKey',
  );
  const secondAttempt = await reserve(
    env,
    repository,
    lease,
    latest,
    latestStatus,
  );
  expect(await authorize(repository, secondAttempt, env.now())).toBe(true);
  const secondSettlement = settlement(secondAttempt);
  confirmed(await repository.settle(secondSettlement));
  await independentDebit(env, secondAttempt.attemptId, 2);
  const before = await repository.inventory(
    first.record.identity,
    maintenanceBudget.reads,
  );
  if (before === null) {
    throw new Error(
      'Expected durable inventory covering both retained identities',
    );
  }
  expect(before.workKeys.toSorted()).toEqual([firstKey, secondKey].toSorted());
  expect(before.attemptIds.toSorted()).toEqual(
    [firstAttempt.attemptId, secondAttempt.attemptId].toSorted(),
  );
  expect(before.operationKeys).toHaveLength(8);
  expect(new Set(before.operationKeys).size).toBe(before.operationKeys.length);
  for (let replay = 0; replay < 3; replay += 1) {
    confirmed(await repository.settle(secondSettlement));
    await repository.settle({ ...secondSettlement, operationId: randomUUID() });
  }
  expect(
    await repository.inventory(first.record.identity, maintenanceBudget.reads),
  ).toEqual(before);
  for (const key of before.operationKeys) {
    const proof = await env.verifier
      .collection('screeningOperations')
      .doc(key)
      .get();
    expect(proof.exists).toBe(true);
    expect(
      Buffer.byteLength(canonicalIngestionJson(proof.data())),
    ).toBeLessThanOrEqual(1_024);
  }
  for (const key of before.workKeys) {
    const snapshot = await env.verifier
      .collection('screeningWork')
      .doc(key)
      .get();
    const { rankingInputText, ...metadata } = snapshot.data() ?? {};
    expect(typeof rankingInputText).toBe('string');
    expect(
      rankingInputContribution(String(rankingInputText)),
    ).toBeLessThanOrEqual(40_960);
    expect(
      Buffer.byteLength(canonicalIngestionJson(metadata)),
    ).toBeLessThanOrEqual(10_240);
    expect(
      Buffer.byteLength(canonicalIngestionJson(snapshot.data())),
    ).toBeLessThanOrEqual(51_200);
  }
  for (const id of before.attemptIds) {
    expect(
      Buffer.byteLength(canonicalIngestionJson(await env.attempt(id))),
    ).toBeLessThanOrEqual(4_096);
  }
  const debit = await env.meter();
  const withdrawal = await env.apply(latest, 'unavailable');
  expect(withdrawal.state).toBe('unavailable');
  await latest.source.delete();
  expect((await latest.source.get()).exists).toBe(false);
  const cleanup = {
    lease,
    identity: first.record.identity,
    deadlineMs: env.now() + 30_000,
  };
  const firstCleanupTransaction = env.transactions.length;
  const limited = await repository.cleanup({
    ...cleanup,
    operationId: randomUUID(),
    budget: { ...maintenanceBudget, deletes: 1 },
  });
  expect(confirmed(limited)).toBe('incomplete');
  const limitedTransactions = env.transactions.slice(firstCleanupTransaction);
  expect(
    limitedTransactions.reduce(
      (sum, transaction) => sum + transaction.deletes,
      0,
    ),
  ).toBeLessThanOrEqual(1);
  confirmed(
    await repository.screening.close({
      lease,
      operationId: 'close-source-cleanup-prefix',
    }),
  );
  const restarted = env.open(true);
  const resumedLease = await env.acquire(restarted, 'cleanup-resumed');
  const pending = await restarted.inventory(
    first.record.identity,
    maintenanceBudget.reads,
  );
  if (pending === null) {
    throw new Error(
      'Expected discoverable inventory after source removal and interruption',
    );
  }
  const remainingProofs = await Promise.all(
    before.operationKeys.map(async (key) => ({
      key,
      exists: (
        await env.verifier.collection('screeningOperations').doc(key).get()
      ).exists,
    })),
  );
  for (const { key, exists } of remainingProofs) {
    if (exists) {
      expect(pending.operationKeys).toContain(key);
    }
  }
  const finalCleanupTransaction = env.transactions.length;
  expect(
    confirmed(
      await restarted.cleanup({
        ...cleanup,
        lease: resumedLease,
        operationId: randomUUID(),
        budget: maintenanceBudget,
      }),
    ),
  ).toBe('complete');
  const completedTransactions = env.transactions.slice(finalCleanupTransaction);
  expect(
    completedTransactions.reduce(
      (sum, transaction) => sum + transaction.reads.length,
      0,
    ),
  ).toBeLessThanOrEqual(maintenanceBudget.reads);
  expect(
    completedTransactions.reduce(
      (sum, transaction) => sum + transaction.writes,
      0,
    ),
  ).toBeLessThanOrEqual(maintenanceBudget.writes);
  expect(
    completedTransactions.reduce(
      (sum, transaction) => sum + transaction.deletes,
      0,
    ),
  ).toBeLessThanOrEqual(maintenanceBudget.deletes);
  const identifyingFields = [
    latest.record.identity.recordId,
    first.input.identity.provenance,
    latest.input.identity.provenance,
    first.input.identity.inputSha256,
    latest.input.identity.inputSha256,
    ...before.workKeys,
    ...before.attemptIds,
  ];
  for (const [collection, keys] of [
    ['screeningWork', before.workKeys],
    ['screeningOperations', before.operationKeys],
  ] as const) {
    for (const key of keys) {
      expect(
        (await env.verifier.collection(collection).doc(key).get()).exists,
      ).toBe(false);
    }
  }
  for (const [collection, keys] of [
    ['screeningAttempts', before.attemptIds],
    ['screeningCommands', before.commandKeys],
  ] as const) {
    for (const key of keys) {
      const state = await env.verifier.collection(collection).doc(key).get();
      if (state.exists) {
        const remaining = canonicalIngestionJson(state.data());
        expect(
          identifyingFields.some((field) => remaining.includes(field)),
        ).toBe(false);
      }
    }
  }
  const owners = await env.verifier.collection('screeningOwners').get();
  expect(owners.size).toBe(1);
  expect(
    identifyingFields.some((field) =>
      owners.docs.some((owner) =>
        canonicalIngestionJson(owner.data()).includes(field),
      ),
    ),
  ).toBe(false);
  expect(
    (await authorityStore.reference(env.verifier, latest.record.identity).get())
      .exists,
  ).toBe(false);
  expect(
    await restarted.inventory(first.record.identity, maintenanceBudget.reads),
  ).toBeNull();
  expect((await unaffected.source.get()).exists).toBe(true);
  expect(canonicalIngestionJson((await unrelatedWork.get()).data())).toBe(
    historicalBytes,
  );
  expect(await env.meter()).toEqual(debit);
  expect((await repository.settle(settlement(secondAttempt))).kind).toBe(
    'refused',
  );
  expect((await register(repository, lease, latest, latestStatus)).kind).toBe(
    'refused',
  );
  expect(
    await restarted.inventory(first.record.identity, maintenanceBudget.reads),
  ).toBeNull();
}, 60_000);

it.each(['expiry', 'retention'] as const)(
  'refuses a replayed source member at the earlier %s deadline',
  async (boundary) => {
    const env = await storageFixture();
    const firstSeenMs = env.utcNow();
    const deadline =
      boundary === 'expiry'
        ? firstSeenMs + 10_000
        : firstSeenMs + env.policy.retentionMs;
    const expiresAt =
      boundary === 'expiry' ? new Date(deadline).toISOString() : null;
    const first = await env.ingest('17', 'Platform Engineer', { expiresAt });
    env.advance(deadline - env.utcNow() - 3_000);
    const replay = await env.ingest('17', 'Platform Engineer', { expiresAt });
    expect(replay.record.revision).toBe(first.record.revision);
    expect(replay.record.firstSeenAt).toBe(first.record.firstSeenAt);
    expect(replay.record.deleteAt > first.record.deleteAt).toBe(true);
    const expected = await env.apply(replay);
    const repository = env.open();
    expect(await repository.readAuthority(expected.member)).toEqual(expected);
    env.advance(deadline - env.utcNow());
    expect(await repository.readAuthority(expected.member)).toBeNull();
    expect((await replay.source.get()).exists).toBe(true);
  },
);
