import { DocumentReference } from '@google-cloud/firestore';
import {
  candidateProfileSchema,
  rankingDecisionsReceiptSchema,
  rankingInputContribution,
  type IngestedVacancy,
} from '@job-scout/core';
import { expect, it } from 'vitest';
import type {
  ScreeningLease,
  ScreeningRepository,
  TransactionIo,
} from '../index.ts';
import {
  bytes,
  confirmed,
  hour,
  prepare,
  profile,
  registration,
  reservation,
  settlement,
  setup,
  work,
} from './test-fixtures/source-ranking/repository.ts';

type Environment = Awaited<ReturnType<typeof setup>>;
type Work = ReturnType<typeof work>;

function reference(
  result: { attemptId?: string; workKey?: string },
  field: 'attemptId' | 'workKey',
) {
  const key = result[field];
  if (!key) {
    throw new Error('Expected the confirmed ' + field);
  }
  return key;
}

async function reserve(
  repo: ScreeningRepository,
  subject: Work,
  lease: ScreeningLease,
  label: string,
) {
  const reserveInput = reservation(subject, lease, label + '-reserve');
  const attemptId = reference(
    confirmed(await repo.claimAndReserve(reserveInput)),
    'attemptId',
  );
  return {
    schemaVersion: reserveInput.schemaVersion,
    source: reserveInput.source,
    participant: reserveInput.participant,
    request: reserveInput.request,
    lease,
    attemptId,
    expectedCharge: reserveInput.charge,
    deadlineMs: lease.commandDeadlineMs - 5_000,
  };
}

async function permit(
  repo: ScreeningRepository,
  subject: Work,
  attempt: Awaited<ReturnType<typeof reserve>>,
) {
  const { meterBinding, scopeId, ledgerGeneration } = reservation(
    subject,
    attempt.lease,
    'unused',
  );
  return repo.confirmDispatch({
    ...attempt,
    meterBinding,
    scopeId,
    ledgerGeneration,
  });
}

async function accepted(
  env: Environment,
  repo: ScreeningRepository,
  subject: Work,
  lease: ScreeningLease,
  label: string,
) {
  const workKey = reference(
    confirmed(
      await repo.registerWork(
        registration(subject, lease, label + '-register'),
      ),
    ),
    'workKey',
  );
  const attempt = await reserve(repo, subject, lease, label);
  confirmed(
    await repo.markDispatchAuthorized({
      ...attempt,
      operationId: label + '-authorize',
    }),
  );
  expect(await permit(repo, subject, attempt)).toBe(true);
  confirmed(
    await repo.settleAttempt(
      settlement(attempt.attemptId, subject, lease, label + '-settle'),
    ),
  );
  const current = await env
    .source()
    .readCurrentRank({ ...env.access(), member: subject.source.member });
  expect(current?.generating.accepted).toMatchObject({ priority: 75 });
  return { workKey, attempt };
}

function blockMutation(env: Environment) {
  let blocked = 0;
  let blockedPath: string | null = null;
  const io: TransactionIo = {
    runTransaction(maxAttempts, action) {
      return env.db.runTransaction(
        (transaction) => {
          const intercepted = new Proxy(transaction, {
            get(target, property) {
              const method: unknown = Reflect.get(target, property);
              if (typeof method !== 'function') {
                return method;
              }
              return (...args: unknown[]): unknown => {
                if (
                  ['delete', 'set', 'update'].includes(String(property)) &&
                  args[0] instanceof DocumentReference &&
                  args[0].path === blockedPath
                ) {
                  blocked += 1;
                  throw new Error(
                    'Synthetic interrupted retirement or erasure',
                  );
                }
                return Reflect.apply(method, target, args);
              };
            },
          });
          return action(intercepted);
        },
        { maxAttempts },
      );
    },
    readStep: (ref) => ref.get(),
  };
  return {
    io,
    timesBlocked: () => blocked,
    arm(path: string | null) {
      blockedPath = path;
    },
  };
}

function extendedDescription(
  length: number,
): IngestedVacancy['content']['description'] {
  const text =
    'Design reliable systems. Provide "safe" analysis for café teams. ' +
    '\\'.repeat(length) +
    '.';
  return { coverage: 'full_as_supplied', format: 'text', original: text, text };
}

it('defers an incompatible successor until predecessor retirement is verified', async () => {
  const env = await setup();
  const first = await env.ingest('61', {
    description: extendedDescription(9_350),
  });
  const oversized = await env.ingest('63', {
    description: extendedDescription(9_500),
  });
  const projected = prepare(first.record);
  if (projected.kind !== 'ok') {
    throw new Error(
      'The large source fixture must fit: ' + JSON.stringify(projected),
    );
  }
  expect(
    rankingInputContribution(projected.value.rankingInputText),
  ).toBeGreaterThan(40_000);
  expect(
    rankingInputContribution(projected.value.rankingInputText),
  ).toBeLessThanOrEqual(40_960);
  expect(prepare(oversized.record)).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'projection_too_large' },
  });

  const source = env.source();
  for (const { evidence } of [first, oversized]) {
    await source.recordFixtureAuthority(evidence);
  }
  const blocking = blockMutation(env);
  const repo = env.screening(blocking.io);
  let lease = await env.acquire(repo, 'source-retirement');
  expect(lease.commandDeadlineMs).toBe(420_000);
  expect(lease.expiresAtMs).toBe(480_000);
  const opening = work(first.record, first.evidence);
  expect(opening.request.bodyBytes).toBeLessThanOrEqual(64 * 1024);
  confirmed(
    await repo.registerWork(registration(opening, lease, 'boundary-register')),
  );
  for (const ordinal of [1, 2, 3]) {
    const operation = 'boundary-transient-' + String(ordinal);
    const attempt = await reserve(repo, opening, lease, operation);
    confirmed(
      await repo.markDispatchAuthorized({
        ...attempt,
        operationId: operation + '-authorize',
      }),
    );
    expect(await permit(repo, opening, attempt)).toBe(true);
    const delivered = settlement(
      attempt.attemptId,
      opening,
      lease,
      operation + '-settle',
    );
    confirmed(
      await repo.settleAttempt({
        ...delivered,
        observation: null,
        receipt: rankingDecisionsReceiptSchema.parse({
          ...delivered.receipt,
          completion: 'unproven',
          disposition: 'transport_failure',
          terminal: 'unproven',
          status: 503,
          metering: {
            kind: 'absent',
            exact: {},
            lowerBound: {},
            unrepresentable: [],
          },
        }),
      }),
    );
    confirmed(await repo.close({ lease, operationId: operation + '-close' }));
    env.advance(60_001);
    lease = await env.acquire(repo, operation + '-next');
  }
  const predecessor = await accepted(env, repo, opening, lease, 'first');
  const stored: unknown = (
    await env.db.doc('screeningWork/' + predecessor.workKey).get()
  ).data();
  if (
    !stored ||
    typeof stored !== 'object' ||
    !('rankingInputText' in stored)
  ) {
    throw new Error('Expected the source-bound Decisions work row');
  }
  const { rankingInputText, ...metadata } = stored;
  expect(rankingInputText).toBe(projected.value.rankingInputText);
  expect(metadata).toMatchObject({
    participations: [1, 2, 3, 4].map((ordinal) => ({ ordinal })),
    accepted: { priority: 75 },
  });
  const terminalBalance = await env.balance();
  expect(
    await repo.claimAndReserve(reservation(opening, lease, 'boundary-fifth')),
  ).toMatchObject({ kind: 'refused' });
  expect(await env.balance()).toEqual(terminalBalance);
  expect(bytes(metadata)).toBeLessThanOrEqual(10_240);
  expect(bytes(stored)).toBeLessThanOrEqual(51_200);

  env.advance(1_000);
  const edit = await env.ingest('61', {
    title: 'Applied data platform engineer',
  });
  await source.recordFixtureAuthority(edit.evidence);
  expect(
    await source.readCurrentRank({
      ...env.access(),
      member: edit.evidence.member,
    }),
  ).toBeNull();
  expect(
    await source.readCurrentRank({
      ...env.access(),
      member: oversized.evidence.member,
    }),
  ).toBeNull();
  const edited = work(edit.record, edit.evidence);
  expect(edited.identity.inputSha256).not.toBe(opening.identity.inputSha256);
  const mismatched = {
    ...edited,
    identity: { ...edited.identity, provenance: opening.identity.provenance },
  };
  expect(
    await repo.registerWork(
      registration(mismatched, lease, 'obsolete-provenance'),
    ),
  ).toMatchObject({ kind: 'refused' });
  const current = await accepted(env, repo, edited, lease, 'second');
  expect(current.workKey).not.toBe(predecessor.workKey);
  const facts = (await edit.ref.get()).data();

  const differentProfile = candidateProfileSchema.parse({
    ...profile,
    profileRevision: 'source-ranking-revised-profile',
  });
  const successor = work(edit.record, edit.evidence, differentProfile);
  blocking.arm('screeningWork/' + predecessor.workKey);
  const faulted = env.source(blocking.io);
  const interrupted = await faulted.cleanDerivatives({
    ...env.access(),
    limit: 1,
    continuation: null,
  });
  expect(interrupted.kind).toBe('incomplete');
  expect(blocking.timesBlocked()).toBeGreaterThan(0);
  const before = await env.db.collection('screeningAttempts').get();
  const retainedBalance = await env.balance();
  const deferred = await repo.registerWork(
    registration(successor, lease, 'third-blocked'),
  );
  expect(deferred.kind).not.toBe('confirmed');
  expect(
    await repo.claimAndReserve(
      reservation(successor, lease, 'third-reserve-blocked'),
    ),
  ).toMatchObject({ kind: 'refused' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(
    before.size,
  );
  expect(await env.balance()).toEqual(retainedBalance);
  expect((await env.db.collection('screeningWork').get()).size).toBe(2);
  expect(
    await repo.readCase({
      schemaVersion: successor.schemaVersion,
      identity: successor.identity,
      source: successor.source,
    }),
  ).toBeNull();

  blocking.arm(null);
  const retired = await env.source().cleanDerivatives({
    ...env.access(),
    limit: 1,
    continuation: interrupted.continuation,
  });
  expect(retired.kind).toBe('verified');
  const next = confirmed(
    await repo.registerWork(registration(successor, lease, 'third-verified')),
  );
  expect(next.workKey).toEqual(expect.any(String));
  expect(
    (await env.db.collection('screeningWork').get()).size,
  ).toBeLessThanOrEqual(2);
  expect((await edit.ref.get()).data()).toEqual(facts);
}, 60_000);

async function derivatives(env: Environment) {
  const collections = await env.db.listCollections();
  const records = new Map<string, unknown>();
  for (const collection of collections) {
    if (
      collection.id.startsWith('ingestion') ||
      collection.id === 'screeningQuota'
    ) {
      continue;
    }
    for (const document of (await collection.get()).docs) {
      records.set(document.ref.path, document.data());
    }
  }
  return records;
}

it('resumes derivative erasure after source removal without releasing liability', async () => {
  const env = await setup();
  const unrelated = await env.ingest('81', {
    title: 'Unrelated fixture vacancy',
  });
  const unrelatedFacts = (await unrelated.ref.get()).data();
  const initial = await derivatives(env);
  const first = await env.ingest('82');
  const source = env.source();
  await source.recordFixtureAuthority(first.evidence);
  const repo = env.screening();
  const label = 'erase-' + first.record.identity.recordId;
  const lease = await env.acquire(repo, label);
  const original = work(first.record, first.evidence);
  const predecessor = await accepted(
    env,
    repo,
    original,
    lease,
    'erasure-predecessor',
  );

  env.advance(1_000);
  const update = await env.ingest('82', {
    title: 'Edited source infrastructure role',
  });
  await source.recordFixtureAuthority(update.evidence);
  const revised = work(update.record, update.evidence);
  const current = await accepted(env, repo, revised, lease, 'erasure-current');
  confirmed(await repo.close({ lease, operationId: 'close-source-erasure' }));
  const balance = await env.balance();
  const due = await derivatives(env);
  const workPaths = [predecessor, current].map(
    ({ workKey }) => 'screeningWork/' + workKey,
  );
  const attemptPaths = [predecessor, current].map(
    ({ attempt }) => 'screeningAttempts/' + attempt.attemptId,
  );
  const links = [predecessor, current].flatMap(({ workKey, attempt }) => [
    workKey,
    attempt.attemptId,
  ]);
  const exactProofs = [...due]
    .filter(
      ([path, value]) =>
        path.startsWith('screeningOperations/') &&
        links.some((link) => JSON.stringify(value).includes(link)),
    )
    .map(([path]) => path);
  expect(exactProofs.length).toBeGreaterThanOrEqual(8);
  for (const path of [...workPaths, ...attemptPaths]) {
    expect(due.has(path), path).toBe(true);
  }
  for (const path of workPaths) {
    const stored = due.get(path);
    expect(stored).toMatchObject({
      accepted: { excerpt: { choice: 'sentence_1' } },
      participations: [{ ordinal: 1 }],
    });
    expect(bytes(stored)).toBeLessThanOrEqual(51_200);
  }
  for (const path of attemptPaths) {
    expect(bytes(due.get(path))).toBeLessThanOrEqual(4_096);
  }
  for (const path of exactProofs) {
    expect(bytes(due.get(path))).toBeLessThanOrEqual(1_024);
  }

  env.advance(71 * hour - 1_000);
  const replay = await env.ingest('82', { title: update.record.content.title });
  expect(replay.record.revision).toBe(update.record.revision);
  expect(replay.record.deleteAt > update.record.deleteAt).toBe(true);
  await source.recordFixtureAuthority(replay.evidence);
  expect(
    await source.readCurrentRank({
      ...env.access(),
      member: replay.evidence.member,
    }),
  ).toMatchObject({ generating: { accepted: { priority: 75 } } });

  env.advance(hour);
  expect(
    await source.readCurrentRank({
      ...env.access(),
      member: replay.evidence.member,
    }),
  ).toBeNull();
  await replay.ref.delete();
  const blocker = blockMutation(env);
  const blockedPath = workPaths[0];
  if (blockedPath === undefined) {
    throw new Error('Expected the predecessor cleanup key');
  }
  blocker.arm(blockedPath);
  const unfinished = await env
    .source(blocker.io)
    .cleanDerivatives({ ...env.access(), limit: 1, continuation: null });
  expect(unfinished.kind).toBe('incomplete');
  expect(blocker.timesBlocked()).toBeGreaterThan(0);
  expect((await env.db.doc(blockedPath).get()).exists).toBe(true);

  const replacement = env.source();
  const verified = await replacement.cleanDerivatives({
    ...env.access(),
    limit: 1,
    continuation: unfinished.continuation,
  });
  expect(verified.kind).toBe('verified');
  const after = await derivatives(env);
  for (const path of [...workPaths, ...attemptPaths, ...exactProofs]) {
    expect(after.has(path), path).toBe(false);
  }
  for (const [path, record] of initial) {
    expect(after.get(path), path).toEqual(record);
  }
  const survivingLinks = JSON.stringify([...after]);
  for (const identifier of [
    first.record.identity.recordId,
    label,
    original.identity.inputSha256,
    ...links,
  ]) {
    expect(survivingLinks).not.toContain(identifier);
  }
  expect((await unrelated.ref.get()).data()).toEqual(unrelatedFacts);
  expect(await env.balance()).toEqual(balance);

  const staleWriter = env.screening();
  const freshLease = await env.acquire(staleWriter, 'stale-source-writer');
  expect(
    await staleWriter.registerWork(
      registration(revised, freshLease, 'recreate-erased-source'),
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await staleWriter.settleAttempt(
      settlement(
        current.attempt.attemptId,
        revised,
        lease,
        'erasure-current-settle',
      ),
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await replacement.readCurrentRank({
      ...env.access(),
      member: replay.evidence.member,
    }),
  ).toBeNull();
  expect(await env.balance()).toEqual(balance);
}, 60_000);

it('fences source changes across authorization and settlement', async () => {
  const env = await setup();
  const first = await env.ingest('71');
  const repo = env.screening(env.faults.seam);
  const lease = await env.acquire(repo, 'source-fencing');
  const stale = work(first.record, first.evidence);
  const authorizationBalance = await env.balance();
  const health = env.db.doc('ingestionSources/jobicy');
  const hold = {
    batch: {
      id: {
        runId: first.record.lastRunId,
        source: 'jobicy',
        requestOrdinal: 1,
      },
      memberCount: 1,
      appliedCount: 0,
    },
    recoveryRequired: true,
  };
  await health.update({ statusApplication: hold });
  expect(
    await repo.registerWork(registration(stale, lease, 'stale-admission')),
  ).toMatchObject({ kind: 'refused' });
  await health.update({
    statusApplication: { batch: null, recoveryRequired: false },
  });
  const source = env.source();
  await source.recordFixtureAuthority(first.evidence);
  confirmed(
    await repo.registerWork(registration(stale, lease, 'fresh-admission')),
  );
  await health.update({ statusApplication: hold });
  expect(
    await repo.claimAndReserve(reservation(stale, lease, 'stale-reservation')),
  ).toMatchObject({ kind: 'refused' });
  expect(await env.balance()).toEqual(authorizationBalance);
  await health.update({
    statusApplication: { batch: null, recoveryRequired: false },
  });
  const pending = await reserve(repo, stale, lease, 'fenced');
  expect(
    await source.listCandidates({
      ...env.access(),
      limit: 1,
      continuation: null,
    }),
  ).toMatchObject({ candidates: [{ authority: first.evidence }] });
  // Change the durable marker after selection and before the authorization transaction.
  await health.update({ statusApplication: hold });
  expect(
    await repo.markDispatchAuthorized({
      ...pending,
      operationId: 'stale-authorize',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(await permit(repo, stale, pending)).toBe(false);
  const unsent = (
    await env.db.doc('screeningAttempts/' + pending.attemptId).get()
  ).data();
  expect(unsent).not.toMatchObject({ state: 'authorized' });
  await health.update({
    statusApplication: { batch: null, recoveryRequired: false },
  });

  for (const scenario of ['source-lost', 'lost-ack', 'unproven'] as const) {
    env.advance(1_000);
    const externalId = {
      'source-lost': '72',
      'lost-ack': '73',
      unproven: '74',
    }[scenario];
    const member = await env.ingest(externalId);
    await source.recordFixtureAuthority(member.evidence);
    const subject = work(member.record, member.evidence);
    confirmed(
      await repo.registerWork(
        registration(subject, lease, scenario + '-register'),
      ),
    );
    const attempt = await reserve(repo, subject, lease, scenario);
    confirmed(
      await repo.markDispatchAuthorized({
        ...attempt,
        operationId: scenario + '-authorize',
      }),
    );
    // At the repository seam a permit delivery is the controlled start barrier.
    expect(await permit(repo, subject, attempt)).toBe(true);
    const balanceBeforeSettlement = await env.balance();
    const loss = async () => {
      env.advance(1);
      const observed = new Date(
        Date.parse(member.evidence.providerCheckedAt) + 1,
      ).toISOString();
      await source.recordFixtureAuthority({
        ...member.evidence,
        state: 'unavailable',
        providerCheckedAt: observed,
        receivedAt: observed,
      });
    };
    if (scenario === 'source-lost') {
      await loss();
      expect(await permit(repo, subject, attempt)).toBe(false);
    } else {
      env.faults.enable('lose_ack');
    }
    if (scenario === 'unproven') {
      env.faults.makeReadbackUnavailable();
    }
    const delivered = settlement(
      attempt.attemptId,
      subject,
      lease,
      scenario + '-settle',
    );
    const result = await repo.settleAttempt(delivered);
    const attemptRef = env.db.doc('screeningAttempts/' + attempt.attemptId);
    expect((await attemptRef.get()).data()).toMatchObject({
      state: 'settled',
      receipt: { status: 200, observedStart: true },
    });
    const balanceAfterSettlement = await env.balance();
    expect(
      balanceAfterSettlement?.meters.filter(({ unit }) => unit === 'requests'),
    ).toEqual(
      balanceBeforeSettlement?.meters.filter(({ unit }) => unit === 'requests'),
    );
    if (scenario === 'unproven') {
      expect(result.kind).toBe('uncertain');
      expect(
        await repo.claimAndReserve(
          reservation(subject, lease, 'fenced-after-unproven'),
        ),
      ).toMatchObject({ kind: 'refused' });
    } else {
      expect(result.kind).toBe('confirmed');
      if (scenario === 'lost-ack') {
        expect(env.faults.readPaths).toContainEqual(
          expect.stringMatching(/^screeningOperations\//u),
        );
        expect(
          await env.source().readCurrentRank({
            ...env.access(),
            member: member.evidence.member,
          }),
        ).toMatchObject({ generating: { accepted: { priority: 75 } } });
        await loss();
      }
      await repo.settleAttempt(delivered);
      expect(
        await env
          .source()
          .readCurrentRank({ ...env.access(), member: member.evidence.member }),
      ).toBeNull();
      expect(await env.balance()).toEqual(balanceAfterSettlement);
    }
  }
}, 60_000);
