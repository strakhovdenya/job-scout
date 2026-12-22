import { readFileSync } from 'node:fs';
import {
  hashIngestionJson,
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  validateScreeningDecisionV2,
  type ScreeningAllowance,
  type ScreeningCharge,
  type ScreeningMeterWindow,
} from '@job-scout/core';
import { expect, it, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningMutation,
  type ScreeningTarget,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';
import { transactionFaults } from '../ingestion/test-fixtures/transaction-io.ts';

const timeOrigin = Date.parse('2026-04-04T12:00:00.000Z');
const datasetId = 'c54c7031-e97b-4e8d-a173-36378f2cfac4';
const scopeId = 'synthetic-b1-shared-org';
const generation = 'ledger-generation-1';
const charge: ScreeningCharge = {
  requests: 1,
  inputTokens: 200,
  completionTokens: 100,
  combinedTokens: 300,
};
const commandLimit: ScreeningCharge = {
  requests: 12,
  inputTokens: 2_400,
  completionTokens: 1_200,
  combinedTokens: 3_600,
};
const possibleLoss = {
  kind: 'retryable',
  delivery: 'possible',
  usage: null,
  rawOutcome: null,
} as const;

function fixture(filename: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + filename, import.meta.url),
      'utf8',
    ),
  );
}

function confirmed<T>(result: ScreeningMutation<T>): T {
  expect(result.kind).toBe('confirmed');
  if (result.kind !== 'confirmed') {
    throw new Error('Expected confirmed durable mutation');
  }
  return result.value;
}

function caseBasis() {
  const inputs = fixture('held-out.inputs.json');
  if (
    !inputs ||
    typeof inputs !== 'object' ||
    !('cases' in inputs) ||
    !Array.isArray(inputs.cases)
  ) {
    throw new Error('Invalid frozen inputs');
  }
  const cases: readonly unknown[] = inputs.cases;
  const [first] = cases;
  if (!first || typeof first !== 'object' || !('vacancy' in first)) {
    throw new Error('Missing fixture screening case');
  }
  const vacancy = screeningVacancyInputSchema.parse(first.vacancy);
  const prepared = prepareScreeningBasis(fixture('profile.json'), vacancy);
  if (prepared.kind !== 'ok') {
    throw new Error('Fixture basis was rejected');
  }
  return prepared.value;
}

async function setup() {
  const config = withFixtureTarget(process.env, (verified) => verified);
  const localTarget = assertLocalEmulatorTarget(config);
  expect(localTarget.baseUrl.origin).toBe('http://127.0.0.1:8080');
  expect(localTarget.projectId).toBe('demo-job-scout-test');
  await probeEmulator(localTarget);
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());

  const faults = transactionFaults(db);
  const target: ScreeningTarget = {
    role: 'fixtures',
    config,
    datasetId,
    store: {
      processId: 'repository-ci-fixture-emulator',
      volumeId: 'repository-ci-fixture-store',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  };
  let elapsed = 0;
  let utc = timeOrigin;
  const controls = {
    now: () => elapsed,
    utcNow: () => utc,
    signal: new AbortController().signal,
    io: faults.seam,
  };
  function open(
    continuity: ScreeningTarget['store']['continuity'] = 'current',
    io = faults.seam,
  ) {
    const repository = createScreeningRepository(
      { ...target, store: { ...target.store, continuity } },
      { ...controls, io },
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  function advance(ms: number) {
    elapsed += ms;
    utc += ms;
  }
  function adjustUtc(ms: number) {
    utc += ms;
  }
  const basis = caseBasis();
  const identity = {
    campaignId: 'frozen-campaign',
    caseId: 'glass-ui',
    campaignDigest: hashIngestionJson(['frozen-campaign', datasetId]),
    caseDigest: hashIngestionJson(basis.input),
    basis: basis.identity,
    requestDigest: hashIngestionJson([
      'synthetic-prepared-request',
      basis.input,
    ]),
  };
  const evaluated = validateScreeningDecisionV2(basis, {
    outcome: 'maybe',
    reasons: [
      {
        kind: 'uncertainty',
        directionId: null,
        summary: 'The exact scope of the interface work is uncertain.',
        evidence: [
          {
            field: 'description',
            segmentId: 'd-1',
            quote: 'Build web interfaces with TypeScript and React.',
          },
        ],
      },
    ],
    technical: [],
    languages: [],
    eligibility: [],
  });
  if (evaluated.kind !== 'ok') {
    throw new Error('Fixture decision was rejected');
  }

  return {
    open,
    openReader: () =>
      open('current', {
        runTransaction: (maxAttempts, work) =>
          db.runTransaction(work, { maxAttempts }),
        readStep: (ref) => ref.get(),
      }),
    advance,
    adjustUtc,
    faults,
    db,
    identity,
    decision: evaluated.value,
  };
}

function allowance(
  remaining = 20,
  ledgerGeneration = generation,
): ScreeningAllowance {
  const meters: Pick<ScreeningMeterWindow, 'id' | 'unit' | 'remaining'>[] = [
    { id: 'parent-rpd', unit: 'requests', remaining },
    { id: 'model-rpm', unit: 'requests', remaining },
    { id: 'model-input', unit: 'inputTokens', remaining: 4_000 },
    { id: 'model-output', unit: 'completionTokens', remaining: 2_000 },
    { id: 'parent-tokens', unit: 'combinedTokens', remaining: 6_000 },
  ];
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: timeOrigin,
    meters: meters.map((meter) => ({
      ...meter,
      startsAtMs: timeOrigin,
      endsAtMs: timeOrigin + 900_000,
    })),
  };
}

it('recovers exact commits and rejects stale execution', async () => {
  const { open, openReader, advance, faults, identity, decision } =
    await setup();
  const first = open();
  confirmed(
    await first.recoverAllowance({
      operationId: 'enroll-scope',
      allowance: allowance(),
      verify: () => Promise.resolve(true),
    }),
  );
  const acquire = {
    operationId: 'acquire-first',
    ownerToken: 'first-owner',
    logicalCommandId: 'first-command',
    commandLimit,
  };
  faults.enable('lose_ack');
  const lease = confirmed(await first.acquire(acquire));
  expect(lease.expiresAtMs).toBe(2_460_000);
  expect(lease.commandDeadlineMs).toBe(2_400_000);
  expect(faults.readPaths.length).toBeGreaterThan(0);
  expect(faults.invocations.every((count) => count <= 2)).toBe(true);
  expect(confirmed(await first.acquire(acquire))).toStrictEqual(lease);
  const next = openReader();
  const secondAcquisition = {
    ...acquire,
    operationId: 'acquire-second',
    ownerToken: 'second-owner',
    logicalCommandId: 'second-command',
  };
  expect((await next.acquire(secondAcquisition)).kind).toBe('refused');

  confirmed(
    await first.registerWork({ operationId: 'register', lease, identity }),
  );
  const claim = {
    operationId: 'claim-first',
    lease,
    identity,
    scopeId,
    ledgerGeneration: generation,
    charge,
  };
  faults.enable('lose_ack');
  const reservation = confirmed(await first.claimAndReserve(claim));
  expect(reservation).toMatchObject({ state: 'reserved', ordinal: 1, charge });
  const reader = openReader();
  expect((await reader.readCase(identity))?.attempts).toStrictEqual([
    reservation,
  ]);
  expect(confirmed(await first.claimAndReserve(claim))).toStrictEqual(
    reservation,
  );
  expect(
    (
      await first.registerWork({
        operationId: 'substituted-request',
        lease,
        identity: {
          ...identity,
          requestDigest: hashIngestionJson('different-wire'),
        },
      })
    ).kind,
  ).toBe('refused');

  const authorize = {
    operationId: 'authorize-first',
    lease,
    identity,
    attemptId: reservation.id,
  };
  faults.enable('lose_ack');
  faults.makeReadbackUnavailable();
  expect(await first.markDispatchAuthorized(authorize)).toMatchObject({
    kind: 'uncertain',
  });
  expect((await reader.readCase(identity))?.accepted).toBeNull();

  advance(2_400_000);
  expect(
    (
      await first.markDispatchAuthorized({
        ...authorize,
        operationId: 'authorize-after-command',
      })
    ).kind,
  ).toBe('refused');
  expect((await next.acquire(secondAcquisition)).kind).toBe('refused');

  advance(60_000);
  const replacement = confirmed(
    await next.acquire({
      ...secondAcquisition,
      operationId: 'acquire-after-expiry',
    }),
  );
  expect(replacement.generation).toBeGreaterThan(lease.generation);
  expect(
    (
      await first.settleAttempt({
        operationId: 'late-response',
        lease,
        identity,
        attemptId: reservation.id,
        settlement: {
          kind: 'accepted',
          delivery: 'responded',
          usage: charge,
          rawOutcome: 'maybe',
          decision,
        },
      })
    ).kind,
  ).toBe('refused');
  expect((await reader.readCase(identity))?.accepted).toBeNull();
  const meters = (await reader.readAllowance(scopeId))?.meters;
  expect(meters?.find(({ id }) => id === 'parent-rpd')?.remaining).toBe(19);
});

it('requires verified allowance after known storage loss', async () => {
  const { open, identity, decision, advance } = await setup();
  const pendingIdentity = { ...identity, caseId: 'pending-after-restore' };
  const registered = open();
  const lease = confirmed(
    await registered.acquire({
      operationId: 'start-blank',
      ownerToken: 'test-owner',
      logicalCommandId: 'logical-blank',
      commandLimit,
    }),
  );
  confirmed(
    await registered.registerWork({
      operationId: 'register-blank',
      lease,
      identity,
    }),
  );
  const claim = {
    operationId: 'claim-blank',
    lease,
    identity,
    scopeId,
    ledgerGeneration: generation,
    charge,
  };
  expect(await registered.readAllowance(scopeId)).toBeNull();
  expect((await registered.claimAndReserve(claim)).kind).toBe('refused');
  expect(await registered.readAllowance(scopeId)).toBeNull();

  confirmed(
    await registered.recoverAllowance({
      operationId: 'verified-enrollment',
      allowance: allowance(),
      verify: () => Promise.resolve(true),
    }),
  );
  const held = confirmed(
    await registered.claimAndReserve({ ...claim, operationId: 'funded' }),
  );
  const prior = confirmed(
    await registered.markDispatchAuthorized({
      operationId: 'dispatched',
      lease,
      identity,
      attemptId: held.id,
    }),
  );
  confirmed(
    await registered.settleAttempt({
      operationId: 'accept-before-replacement',
      lease,
      identity,
      attemptId: prior.id,
      settlement: {
        kind: 'accepted',
        delivery: 'responded',
        usage: charge,
        rawOutcome: 'maybe',
        decision,
      },
    }),
  );
  confirmed(
    await registered.registerWork({
      operationId: 'register-pending-before-replacement',
      lease,
      identity: pendingIdentity,
    }),
  );
  confirmed(await registered.close({ operationId: 'closed', lease }));

  for (const continuity of ['reset', 'restored'] as const) {
    const replaced = open(continuity);
    if (continuity === 'restored') {
      expect((await replaced.readCase(identity))?.accepted).toStrictEqual(
        decision,
      );
    }
    const acquired = await replaced.acquire({
      operationId: 'acquire-' + continuity,
      ownerToken: 'owner-' + continuity,
      logicalCommandId: 'command-' + continuity,
      commandLimit,
    });
    if (acquired.kind === 'confirmed') {
      expect(
        (
          await replaced.claimAndReserve({
            ...claim,
            operationId: 'claim-' + continuity,
            lease: acquired.value,
            identity: pendingIdentity,
          })
        ).kind,
      ).toBe('refused');
      confirmed(
        await replaced.close({
          operationId: 'close-' + continuity,
          lease: acquired.value,
        }),
      );
    } else {
      expect(acquired.kind).toBe('refused');
    }
    expect(
      (
        await replaced.recoverAllowance({
          operationId: 'unverified-' + continuity,
          allowance: allowance(),
          verify: () => Promise.resolve(false),
        })
      ).kind,
    ).toBe('refused');
  }

  advance(61_000);
  const restored = open('restored');
  const verified = allowance(2, 'verified-after-restore');
  confirmed(
    await restored.recoverAllowance({
      operationId: 'verified-recovery',
      allowance: verified,
      verify: () => Promise.resolve(true),
    }),
  );
  const recoveredAllowance = await restored.readAllowance(scopeId);
  expect(recoveredAllowance?.generation).toBe(verified.generation);
  expect(
    recoveredAllowance?.meters.find(({ id }) => id === 'parent-rpd')?.remaining,
  ).toBe(2);
  const recoveredLease = confirmed(
    await restored.acquire({
      operationId: 'acquire-recovered',
      ownerToken: 'later-owner',
      logicalCommandId: 'later-command',
      commandLimit,
    }),
  );
  expect(
    (
      await restored.claimAndReserve({
        ...claim,
        operationId: 'stale-generation',
        lease: recoveredLease,
        identity: pendingIdentity,
      })
    ).kind,
  ).toBe('refused');
  expect(
    (
      await restored.claimAndReserve({
        ...claim,
        operationId: 'resumed',
        lease: recoveredLease,
        identity: pendingIdentity,
        ledgerGeneration: verified.generation,
      })
    ).kind,
  ).toBe('confirmed');
});

it('defers when an applicable meter window expires within a valid lease', async () => {
  const { open, advance, identity } = await setup();
  const repository = open();
  const enrolled = allowance();
  confirmed(
    await repository.recoverAllowance({
      operationId: 'enroll-short-model-window',
      allowance: {
        ...enrolled,
        meters: enrolled.meters.map((meter) => {
          if (meter.id === 'model-rpm') {
            return { ...meter, endsAtMs: timeOrigin + 60_000 };
          }
          return meter;
        }),
      },
      verify: () => Promise.resolve(true),
    }),
  );
  const lease = confirmed(
    await repository.acquire({
      operationId: 'acquire-before-window-end',
      ownerToken: 'window-test-owner',
      logicalCommandId: 'window-test-command',
      commandLimit,
    }),
  );
  confirmed(
    await repository.registerWork({
      operationId: 'register-before-window-end',
      lease,
      identity,
    }),
  );

  advance(60_000);
  expect(
    await repository.claimAndReserve({
      operationId: 'reserve-at-window-end',
      lease,
      identity,
      scopeId,
      ledgerGeneration: generation,
      charge,
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await repository.readCase(identity))?.attempts).toHaveLength(0);
});

it('cannot spend when active persisted quota becomes corrupt', async () => {
  const { open, db, identity } = await setup();
  const writer = open();
  confirmed(
    await writer.recoverAllowance({
      operationId: 'register-persisted-allowance',
      allowance: allowance(),
      verify: () => Promise.resolve(true),
    }),
  );
  // The freshly reset fixture project contains only the enrollment effects.
  // Find its meter witness from real snapshots without copying storage paths.
  const roots = await db.listCollections();
  const top = (await Promise.all(roots.map((root) => root.get()))).flatMap(
    (snapshot) => snapshot.docs,
  );
  const nested = (
    await Promise.all(top.map((document) => document.ref.listCollections()))
  ).flat();
  const documents = top.concat(
    (await Promise.all(nested.map((collection) => collection.get()))).flatMap(
      (snapshot) => snapshot.docs,
    ),
  );
  const meter = documents.find(
    (document) =>
      document.id === 'model-input' ||
      JSON.stringify(document.data()).includes('model-input'),
  );
  if (!meter) {
    throw new Error(
      'Expected the enrollment to persist the test input-token meter',
    );
  }
  await meter.ref.set({ generation, remaining: 'malformed synthetic balance' });

  const reopened = open();
  const command = await reopened.acquire({
    operationId: 'acquire-with-corrupt-quota',
    ownerToken: 'corrupt-quota-owner',
    logicalCommandId: 'corrupt-quota-command',
    commandLimit,
  });
  if (command.kind === 'confirmed') {
    confirmed(
      await reopened.registerWork({
        operationId: 'register-with-corrupt-quota',
        lease: command.value,
        identity,
      }),
    );
    expect(
      await reopened.claimAndReserve({
        operationId: 'reserve-with-corrupt-quota',
        lease: command.value,
        identity,
        scopeId,
        ledgerGeneration: generation,
        charge,
      }),
    ).toMatchObject({ kind: 'refused' });
    expect((await reopened.readCase(identity))?.attempts).toHaveLength(0);
    return;
  }
  expect(command.kind).toBe('refused');
});

it('releases proven unused units, holds lost charges and closes on over-bound usage', async () => {
  const { open, advance, adjustUtc, identity } = await setup();
  const repository = open();
  confirmed(
    await repository.recoverAllowance({
      operationId: 'enroll',
      allowance: allowance(4),
      verify: () => Promise.resolve(true),
    }),
  );
  const lease = confirmed(
    await repository.acquire({
      operationId: 'acquire',
      ownerToken: 'owner',
      logicalCommandId: 'command',
      commandLimit,
    }),
  );
  const otherCase = { ...identity, caseId: 'other-case' };
  const lastCase = { ...identity, caseId: 'last-case' };
  for (const row of [identity, otherCase, lastCase]) {
    confirmed(
      await repository.registerWork({
        operationId: 'register-' + row.caseId,
        lease,
        identity: row,
      }),
    );
  }
  const claim = {
    lease,
    scopeId,
    ledgerGeneration: generation,
    charge,
  };
  const unsent = confirmed(
    await repository.claimAndReserve({
      ...claim,
      operationId: 'hold-unsent',
      identity,
    }),
  );
  confirmed(
    await repository.markDispatchAuthorized({
      operationId: 'authorize-unsent',
      lease,
      identity,
      attemptId: unsent.id,
    }),
  );
  confirmed(
    await repository.settleAttempt({
      operationId: 'settle-unsent',
      lease,
      identity,
      attemptId: unsent.id,
      settlement: { ...possibleLoss, delivery: 'unsent' },
    }),
  );
  const afterUnsent = (await repository.readAllowance(scopeId))?.meters;
  expect(afterUnsent?.find(({ id }) => id === 'model-rpm')?.remaining).toBe(4);

  advance(1_000);
  const uncertain = confirmed(
    await repository.claimAndReserve({
      ...claim,
      operationId: 'hold-lost',
      identity: otherCase,
    }),
  );
  confirmed(
    await repository.markDispatchAuthorized({
      operationId: 'authorize-lost',
      lease,
      identity: otherCase,
      attemptId: uncertain.id,
    }),
  );
  confirmed(
    await repository.settleAttempt({
      operationId: 'settle-lost',
      lease,
      identity: otherCase,
      attemptId: uncertain.id,
      settlement: possibleLoss,
    }),
  );
  const afterLoss = (await repository.readAllowance(scopeId))?.meters;
  expect(afterLoss?.find(({ id }) => id === 'model-rpm')?.remaining).toBe(3);

  adjustUtc(-2_000);
  expect(
    (
      await repository.claimAndReserve({
        ...claim,
        operationId: 'backwards-clock',
        identity: lastCase,
      })
    ).kind,
  ).toBe('refused');
  expect((await repository.readCase(lastCase))?.attempts).toHaveLength(0);
  adjustUtc(2_000);
  advance(1_000);
  const over = confirmed(
    await repository.claimAndReserve({
      ...claim,
      operationId: 'hold-over',
      identity: lastCase,
    }),
  );
  confirmed(
    await repository.markDispatchAuthorized({
      operationId: 'authorize-over',
      lease,
      identity: lastCase,
      attemptId: over.id,
    }),
  );
  const actualCharge = {
    ...charge,
    completionTokens: 101,
    combinedTokens: 301,
  };
  const settled = confirmed(
    await repository.settleAttempt({
      operationId: 'settle-over',
      lease,
      identity: lastCase,
      attemptId: over.id,
      settlement: {
        kind: 'permanent',
        delivery: 'responded',
        usage: actualCharge,
        rawOutcome: 'maybe',
      },
    }),
  );
  expect(settled.attempts).toMatchObject([
    { settlement: { usage: actualCharge } },
  ]);
  expect(
    (
      await repository.claimAndReserve({
        ...claim,
        operationId: 'scope-closed',
        identity,
      })
    ).kind,
  ).toBe('refused');
});
