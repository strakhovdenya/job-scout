import { DocumentReference } from '@google-cloud/firestore';
import {
  candidateProfileSchema,
  rankingDecisionsReceiptSchema,
  rankingInputContribution,
  type DecisionsProof,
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
  epoch,
  hour,
  prepare,
  profile,
  registration,
  reservation,
  settlement,
  setup,
  work,
} from './test-fixtures/source-ranking/repository.ts';
import { createIngestionCommand, createIngestionRepository } from '../index.ts';
import {
  datasetId,
  fixtureObservation,
  noFetched,
  runSeed,
  successfulFinish,
} from '../ingestion/test-fixtures/run-documents.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import { vacancyObservationSchema } from '@job-scout/core';
import { randomUUID } from 'node:crypto';
import { authority as buildAuthority } from './test-fixtures/source-ranking/repository.ts';

type Environment = Awaited<ReturnType<typeof setup>>;
type Work = ReturnType<typeof work>;

function reference(result: DecisionsProof, field: 'attemptId' | 'workKey') {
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
  expect(lease.commandDeadlineMs).toBe(2_400_000);
  expect(lease.expiresAtMs).toBe(2_460_000);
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

function countOperations(env: Environment) {
  let reads = 0;
  let writes = 0;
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
                const name = String(property);
                if (name === 'get' || name === 'getAll') {
                  reads += Math.max(1, args.length);
                } else if (
                  name === 'set' ||
                  name === 'create' ||
                  name === 'update' ||
                  name === 'delete'
                ) {
                  writes += 1;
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
    readStep: (ref) => {
      reads += 1;
      return ref.get();
    },
  };
  return {
    io,
    snapshot: () => ({ reads, writes }),
    reset() {
      reads = 0;
      writes = 0;
    },
  };
}

async function ingestSyntheticBatch(env: Environment, externalIds: string[]) {
  const now = new Date(epoch).toISOString();
  const runId = randomUUID();
  const ingestionRepo = createIngestionRepository(env.db, {
    now: () => now,
    elapsedMs: () => 0,
    createDatasetId: () => datasetId,
    command: createIngestionCommand(420_000, true),
  });
  const acquired = await ingestionRepo.acquireLease(randomUUID());
  if (!acquired.ok) {
    throw new Error('Expected the fixture ingestion lease');
  }
  const { lease } = acquired;
  const observations = externalIds.map((externalId) => {
    const base = fixtureObservation(runId, externalId);
    return vacancyObservationSchema.parse({
      ...base,
      observedAt: now,
      sourceUpdatedAt: now,
      expiresAt: null,
      content: {
        ...base.content,
        title: base.content.title + ' #' + externalId,
      },
    });
  });
  let released = false;
  try {
    expect(
      await ingestionRepo.startRun(lease, runSeed(runId, now)),
    ).toMatchObject({ kind: 'started' });
    for (let offset = 0; offset < observations.length; offset += 1) {
      const chunk = observations.slice(offset, offset + 1);
      expect(
        await ingestionRepo.commitObservations({
          lease,
          runId,
          source: 'jobicy',
          sequence: offset,
          observations: chunk,
          fetchedDelta: noFetched,
        }),
      ).toMatchObject({ kind: 'committed' });
    }
    await ingestionRepo.finishRun(lease, runId, successfulFinish);
    await ingestionRepo.releaseLease(lease);
    released = true;
  } finally {
    if (!released) {
      await ingestionRepo.releaseLease(lease).catch(() => undefined);
    }
  }
  const results = [];
  for (const observation of observations) {
    const ref = env.db.doc(
      'ingestionVacancies/' + observation.identity.recordId,
    );
    const record = readVacancy(await ref.get());
    if (record === null) {
      throw new Error(
        'Expected ingested vacancy ' + observation.identity.recordId,
      );
    }
    results.push({ ref, record, evidence: buildAuthority(record, epoch) });
  }
  return results;
}

it('reduces Firestore reads and writes during initial screeningWork registration', async () => {
  const env = await setup();
  const source = env.source();
  const ids = Array.from({ length: 100 }, (_, i) => String(1001 + i));
  const ingested = await ingestSyntheticBatch(env, ids);
  for (const member of ingested) {
    await source.recordFixtureAuthority(member.evidence);
  }

  const freshProfile = candidateProfileSchema.parse({
    ...profile,
    profileRevision: profile.profileRevision + '-fresh-sha256',
  });

  const counter = countOperations(env);
  const repo = env.screening(counter.io);
  const lease = await env.acquire(repo, 'batch-registration-reads');
  counter.reset();

  let confirmedCount = 0;
  let refusedCount = 0;

  for (let index = 0; index < ingested.length; index += 1) {
    const item = ingested[index];
    if (!item) {
      throw new Error('Expected ingested vacancy at index ' + String(index));
    }
    if (index === 50) {
      env.advance(1);
      const revokedAt = new Date(
        Date.parse(item.evidence.providerCheckedAt) + 1,
      ).toISOString();
      await source.recordFixtureAuthority({
        ...item.evidence,
        state: 'unavailable',
        providerCheckedAt: revokedAt,
        receivedAt: revokedAt,
      });
    }
    const subject = work(item.record, item.evidence, freshProfile);
    const result = await repo.registerWork(
      registration(subject, lease, 'batch-reg-' + String(index + 1)),
    );
    if (result.kind === 'confirmed') {
      confirmedCount += 1;
    } else if (result.kind === 'refused') {
      refusedCount += 1;
    }
  }

  const totals = counter.snapshot();
  // Mid-batch source retirement must fail closed.
  expect(confirmedCount).toBe(99);
  expect(refusedCount).toBe(1);

  // Materially below the measured ~24k reads / ~6k writes baseline for 100 vacancies.
  expect(
    totals.reads,
    'Expected batched registration reads < 600 (measured ' +
      String(totals.reads) +
      ' reads, ' +
      String(totals.writes) +
      ' writes)',
  ).toBeLessThan(600);
  expect(
    totals.writes,
    'Expected batched registration writes < 300 (measured ' +
      String(totals.reads) +
      ' reads, ' +
      String(totals.writes) +
      ' writes)',
  ).toBeLessThan(300);
}, 120_000);

it('handles bounded concurrent claims and atomic abandon refunds without quota drift', async () => {
  const env = await setup();
  const source = env.source();
  const ingested = await ingestSyntheticBatch(env, ['2001', '2002', '2003']);
  for (const member of ingested) {
    await source.recordFixtureAuthority(member.evidence);
  }

  const repo = env.screening();
  const lease = await env.acquire(repo, 'concurrent-claims');
  const subjects = ingested.map((member) =>
    work(member.record, member.evidence),
  );
  for (let index = 0; index < subjects.length; index += 1) {
    const subject = subjects[index];
    if (!subject) {
      throw new Error('Expected subject at index ' + String(index));
    }
    confirmed(
      await repo.registerWork(
        registration(subject, lease, 'conc-reg-' + String(index + 1)),
      ),
    );
  }

  const initialBalance = await env.balance();
  const initialRpm = initialBalance?.meters.find(
    ({ id }) => id === 'rpm',
  )?.remaining;
  const initialRpd = initialBalance?.meters.find(
    ({ id }) => id === 'rpd',
  )?.remaining;
  expect(initialRpm).toBeDefined();
  expect(initialRpd).toBeDefined();

  // Attempt 3 overlapping claimAndReserve calls under the same lease.
  const reservedResults = await Promise.all(
    subjects.map((subject, index) =>
      repo.claimAndReserve(
        reservation(subject, lease, 'conc-reserve-' + String(index + 1)),
      ),
    ),
  );
  const confirmedClaims = reservedResults.filter(
    (entry) => entry.kind === 'confirmed',
  );
  expect(
    confirmedClaims.length,
    'Expected all 3 bounded concurrent claims to succeed on screeningOwners',
  ).toBe(3);

  // Settle the first claim; leave the other two pre-dispatch (reserved) to be refunded on close.
  const firstSubject = subjects[0];
  const firstReserved = reservedResults[0];
  if (!firstSubject || !firstReserved) {
    throw new Error('Expected first subject and reservation');
  }
  const firstAttemptId = reference(confirmed(firstReserved), 'attemptId');
  const firstReserve = reservation(firstSubject, lease, 'unused');
  const firstAttempt = {
    schemaVersion: firstReserve.schemaVersion,
    source: firstReserve.source,
    participant: firstReserve.participant,
    request: firstReserve.request,
    lease,
    attemptId: firstAttemptId,
    expectedCharge: firstReserve.charge,
    deadlineMs: lease.commandDeadlineMs - 5_000,
  };
  confirmed(
    await repo.markDispatchAuthorized({
      ...firstAttempt,
      operationId: 'conc-authorize-1',
    }),
  );
  expect(await permit(repo, firstSubject, firstAttempt)).toBe(true);
  confirmed(
    await repo.settleAttempt(
      settlement(firstAttemptId, firstSubject, lease, 'conc-settle-1'),
    ),
  );

  // Closing the lease invokes abandon() for the 2 pre-dispatch claims.
  confirmed(await repo.close({ lease, operationId: 'conc-close' }));

  const finalBalance = await env.balance();
  const finalRpm = finalBalance?.meters.find(
    ({ id }) => id === 'rpm',
  )?.remaining;
  const finalRpd = finalBalance?.meters.find(
    ({ id }) => id === 'rpd',
  )?.remaining;
  expect(finalRpm).toBe((initialRpm ?? 0) - 1);
  expect(finalRpd).toBe((initialRpd ?? 0) - 1);
}, 60_000);
