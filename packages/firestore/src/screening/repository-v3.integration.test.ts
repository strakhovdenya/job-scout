import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  canonicalIngestionJson,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  screeningVacancyInputSchema,
  validateScreeningDecisionV3,
  type ScreeningAllowance,
  type ScreeningCharge,
  type ScreeningPhysicalReceiptV3,
  type ScreeningBasisV1,
} from '@job-scout/core';
import { expect, it, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningGroupV3,
  type ScreeningMutation,
  type ScreeningWorkIdentityV3,
  type TransactionIo,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';
import { transactionFaults } from '../ingestion/test-fixtures/transaction-io.ts';

const version = { schemaVersion: 3 } as const;
const scopeId = 'synthetic-v3-meter';
const ledgerGeneration = 'synthetic-v3-ledger';
const timeOrigin = Date.parse('2026-04-04T12:00:00.000Z');
const charge = {
  requests: 1,
  inputTokens: 5_000,
  completionTokens: 400,
  combinedTokens: 5_400,
};
const exact = {
  requests: 1,
  inputTokens: 240,
  completionTokens: 100,
  combinedTokens: 340,
};
const commandLimit = {
  requests: 10,
  inputTokens: 50_000,
  completionTokens: 4_000,
  combinedTokens: 54_000,
};
const physicalReceipt: ScreeningPhysicalReceiptV3 = {
  ...version,
  delivery: 'responded',
  completion: 'evidenced',
  observedStart: true,
  envelope: 'attributable',
  disposition: 'completed',
  receiptDigest: digest('synthetic completion'),
  metering: {
    kind: 'reliable',
    exact,
    lowerBound: {},
    unrepresentable: [],
  },
};

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function fixtureCases() {
  const document = fixture('tuning.inputs.json');
  if (
    !document ||
    typeof document !== 'object' ||
    !('cases' in document) ||
    !Array.isArray(document.cases)
  ) {
    throw new Error('Missing frozen tuning cases');
  }
  const cases: unknown[] = document.cases;
  return cases.slice(0, 3).map((entry) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('caseId' in entry) ||
      typeof entry.caseId !== 'string' ||
      !('vacancy' in entry)
    ) {
      throw new Error('Missing frozen tuning case identity');
    }
    return {
      caseId: entry.caseId,
      vacancy: screeningVacancyInputSchema.parse(entry.vacancy),
    };
  });
}

function confirmed<T>(result: ScreeningMutation<T>): T {
  expect(result.kind).toBe('confirmed');
  if (result.kind !== 'confirmed') {
    throw new Error('Expected a confirmed transaction');
  }
  return result.value;
}

function allowance(requests: number): ScreeningAllowance {
  const balances = [
    { id: 'parent-requests', unit: 'requests', remaining: requests },
    { id: 'model-input', unit: 'inputTokens', remaining: 20_000 },
    { id: 'model-generation', unit: 'completionTokens', remaining: 2_000 },
    { id: 'parent-combined', unit: 'combinedTokens', remaining: 22_000 },
  ] as const;
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: timeOrigin,
    meters: balances.map((meter) => ({
      ...meter,
      startsAtMs: timeOrigin,
      endsAtMs: timeOrigin + 3_600_000,
    })),
  };
}

function participants(maximumEvidence: boolean) {
  const profile = candidateProfileSchema.parse(fixture('profile.json'));
  const cases = fixtureCases();
  const bases: ScreeningBasisV1[] = [];
  const identities: ScreeningWorkIdentityV3[] = [];
  const names = Array.from(
    { length: 8 },
    (_, index) => 'Component ' + String(index + 1) + ' ' + 'S'.repeat(175),
  );
  const description = names.map((name) => name + ' is required.').join('\n\n');
  for (const { caseId, vacancy } of cases) {
    const observation = vacancy.observation;
    const input = maximumEvidence
      ? {
          ...vacancy,
          observation: {
            ...observation,
            content: {
              ...observation.content,
              description: {
                coverage: 'full_as_supplied' as const,
                format: 'text' as const,
                original: description,
                text: description,
              },
            },
          },
        }
      : vacancy;
    const basis = prepareScreeningBasis(profile, input);
    if (basis.kind !== 'ok') {
      throw new Error(
        'Synthetic vacancy did not prepare: ' + basis.problem.code,
      );
    }
    bases.push(basis.value);
    identities.push({
      ...version,
      campaignId: 'repository-v3-campaign',
      campaignDigest: digest('synthetic repository campaign'),
      caseId,
      caseDigest: digest(caseId + ':' + basis.value.identity.inputHash),
      basis: basis.value.identity,
    });
  }
  const [first, second, fresh] = identities;
  const prepared = prepareScreeningContextV3(profile, bases.slice(0, 2));
  const singleton = prepareScreeningContextV3(profile, bases.slice(2));
  if (
    !first ||
    !second ||
    !fresh ||
    prepared.kind !== 'ok' ||
    singleton.kind !== 'ok'
  ) {
    throw new Error(
      'Expected an independently prepared pair and a distinct ready singleton',
    );
  }
  function groupOf(
    ordered: readonly ScreeningWorkIdentityV3[],
  ): ScreeningGroupV3 {
    const composition = ordered.map(({ caseId }) => caseId).join('/');
    return {
      members: ordered.map((identity, position) => ({
        identity,
        position,
        localId: 'p' + String(position + 1),
      })),
      requestDigest: digest('fixture-request/' + composition),
      captureDigest: digest('fixture-capture/' + composition),
      bodyDigest: digest('fixture-body/' + composition),
    };
  }
  const group = groupOf([first, second]);
  const observations = group.members.map(({ localId }) => {
    const technical = maximumEvidence
      ? names.flatMap((name, index) => {
          const ref = 'd-' + String(index + 1);
          return [
            {
              name,
              ref,
              role: 'qualification',
              requirement: 'required',
              polarity: 'affirmed',
            },
            {
              name,
              ref,
              role: 'context',
              requirement: 'unspecified',
              polarity: 'affirmed',
            },
          ];
        })
      : [];
    const validation = validateScreeningDecisionV3(prepared.value, {
      id: localId,
      outcome: 'maybe',
      links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-1'] }],
      conditionRefs: [],
      critical: [],
      technical,
    });
    expect(validation).toMatchObject({ kind: 'ok', structuralValid: true });
    if (maximumEvidence) {
      expect(validation.rawTechnical).toHaveLength(16);
      expect(
        Buffer.byteLength(JSON.stringify(validation.rawTechnical), 'utf8'),
      ).toBeGreaterThan(4_000);
    }
    return {
      id: localId,
      present: true,
      structuralValid: true,
      rawOutcome: 'maybe' as const,
      factualEvidence: validation.factualEvidence,
      validation,
    };
  });
  const withheld = observations.map(({ id, validation }) => {
    const unresolved = validateScreeningDecisionV3(prepared.value, {
      id,
      outcome: 'maybe',
      links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-99'] }],
      conditionRefs: [],
      critical: [],
      technical: validation.rawTechnical?.map(({ claim }) => claim) ?? [],
    });
    expect(unresolved).toMatchObject({
      kind: 'unresolved',
      structuralValid: true,
    });
    return {
      id,
      present: true,
      structuralValid: true,
      rawOutcome: 'maybe' as const,
      factualEvidence: unresolved.factualEvidence,
      validation: unresolved,
    };
  });
  return {
    first,
    second,
    fresh,
    group,
    observations,
    withheld,
    freshGroup: groupOf([fresh]),
    mixedGroup: groupOf([first, fresh]),
  };
}

async function setup({ requests = 12, maximumEvidence = false } = {}) {
  const config = withFixtureTarget(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  const faults = transactionFaults(db);
  let queuedWrites = 0;
  const io: TransactionIo = {
    ...faults.seam,
    runTransaction(maxAttempts, operation) {
      return faults.seam.runTransaction(maxAttempts, (transaction) =>
        operation(
          new Proxy(transaction, {
            get(target, key): unknown {
              const method: unknown = Reflect.get(target, key);
              if (typeof method !== 'function') {
                return method;
              }
              return (...args: unknown[]): unknown => {
                if (
                  key === 'set' ||
                  key === 'create' ||
                  key === 'update' ||
                  key === 'delete'
                ) {
                  queuedWrites += 1;
                }
                return Reflect.apply(method, target, args);
              };
            },
          }),
        ),
      );
    },
  };
  let now = 0;
  const target = {
    role: 'fixtures',
    config,
    datasetId: '63e6301c-4603-44b7-8118-2c9fd0be9bf2',
    store: {
      continuity: 'current',
      processId: 'disposable-fixture-v3',
      volumeId: 'disposable-fixture-v3',
      hubUrl: 'http://127.0.0.1:4400',
    },
  } as const;
  function open(continuity: 'current' | 'reset' = 'current') {
    const repository = createScreeningRepository(
      { ...target, store: { ...target.store, continuity } },
      {
        now: () => now,
        utcNow: () => timeOrigin + now,
        signal: new AbortController().signal,
        io,
      },
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  const repo = open();
  const cases = participants(maximumEvidence);
  confirmed(
    await repo.recoverAllowance({
      operationId: 'enroll-v3-allowance',
      allowance: allowance(requests),
      verify: () => Promise.resolve(true),
    }),
  );
  const lease = confirmed(
    await repo.acquire({
      operationId: 'acquire-v3',
      ownerToken: 'v3-owner',
      logicalCommandId: 'command-v3',
      commandLimit,
    }),
  );
  function register() {
    return Promise.all(
      [cases.first, cases.second].map(async (identity) =>
        confirmed(
          await repo.registerWork({
            ...version,
            identity,
            lease,
            operationId: 'register-' + identity.caseId,
          }),
        ),
      ),
    );
  }
  const claim = {
    ...version,
    lease,
    group: cases.group,
    scopeId,
    ledgerGeneration,
    charge,
  };
  async function reserveAndAuthorize(
    currentLease = lease,
    operation = 'first',
    repository = repo,
    group = cases.group,
  ) {
    const reserved = confirmed(
      await repository.claimAndReserve({
        ...claim,
        group,
        lease: currentLease,
        operationId: 'reserve-' + operation,
      }),
    );
    expect(reserved.transition).toBe('reserved');
    const { attemptId } = reserved;
    if (!attemptId) {
      throw new Error('Confirmed reserve lacked the physical attempt ID');
    }
    const attempt = { ...version, attemptId, group };
    expect(
      confirmed(
        await repository.markDispatchAuthorized({
          ...attempt,
          lease: currentLease,
          operationId: 'authorize-' + operation,
        }),
      ),
    ).toMatchObject({ transition: 'authorized', attemptId });
    expect(
      await repository.confirmDispatch({
        ...attempt,
        lease: currentLease,
        scopeId,
        ledgerGeneration,
      }),
    ).toBe(true);
    return attempt;
  }
  async function commandDocument() {
    const [document] = (await db.collection('screeningCommands').get()).docs;
    if (!document) {
      throw new Error('Expected a persisted command');
    }
    return document;
  }
  return {
    db,
    repo,
    open,
    ...cases,
    claim,
    lease,
    faults,
    get queuedWrites() {
      return queuedWrites;
    },
    register,
    reserveAndAuthorize,
    commandDocument,
    advance(ms: number) {
      now += ms;
    },
  };
}

async function recoverVerifiedAllowance(
  repo: Awaited<ReturnType<typeof setup>>['repo'],
) {
  const generation = 'ledger-after-verified-recovery';
  confirmed(
    await repo.recoverAllowance({
      operationId: 'recover-verified-unused-window',
      allowance: { ...allowance(1), generation },
      verify: () => Promise.resolve(true),
    }),
  );
  return generation;
}

async function confirmFreshClaim(
  env: Awaited<ReturnType<typeof setup>>,
  generation: string,
) {
  const { claim, repo, freshGroup } = env;
  const reserve = confirmed(
    await repo.claimAndReserve({
      ...claim,
      ledgerGeneration: generation,
      group: freshGroup,
      operationId: 'fresh-group-after-recovery',
    }),
  );
  expect(reserve).toMatchObject({ transition: 'reserved' });
  expect((await repo.readCase(env.fresh))?.participations).toMatchObject([
    { ordinal: 1, position: 0, attemptId: reserve.attemptId },
  ]);
}

it('claims all exact participants once and defers without consuming ordinals', async () => {
  const env = await setup({ requests: 1 });
  await env.register();
  const { claim, repo, first, second, db } = env;
  const wrongSecond = { ...second, basis: first.basis };
  const mismatched = {
    ...claim.group,
    members: [
      { identity: first, localId: 'p1', position: 0 },
      { identity: wrongSecond, localId: 'p2', position: 1 },
    ],
  };
  expect(
    await repo.claimAndReserve({
      ...claim,
      group: mismatched,
      operationId: 'wrong-basis',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await repo.claimAndReserve({
      ...claim,
      lease: { ...claim.lease, generation: claim.lease.generation + 1 },
      operationId: 'stale-owner',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await repo.readCase(first))?.participations).toEqual([]);
  expect((await repo.readCase(second))?.participations).toEqual([]);
  expect((await db.collection('screeningAttempts').get()).size).toBe(0);

  const attempt = await env.reserveAndAuthorize();
  for (const [position, member] of [first, second].entries()) {
    expect((await repo.readCase(member))?.participations).toMatchObject([
      { position, ordinal: 1, attemptId: attempt.attemptId },
    ]);
  }
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
  expect((await env.commandDocument()).get('debit')).toEqual(charge);
  confirmed(
    await repo.settleAttempt({
      ...attempt,
      lease: env.lease,
      operationId: 'settle',
      receipt: physicalReceipt,
      observations: env.observations,
    }),
  );
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
  expect((await env.commandDocument()).get('debit')).toEqual(exact);

  const other = env.fresh;
  expect(other.basis.recordId).not.toBe(second.basis.recordId);
  confirmed(
    await repo.registerWork({
      ...version,
      identity: other,
      lease: env.lease,
      operationId: 'register-tail',
    }),
  );
  env.advance(1_000);
  const group = env.freshGroup;
  const beforeDeferral = await repo.readAllowance(scopeId);
  expect(beforeDeferral?.meters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'parent-requests', remaining: 0 }),
      expect.objectContaining({ id: 'model-input', remaining: 19_760 }),
      expect.objectContaining({ id: 'model-generation', remaining: 1_900 }),
      expect.objectContaining({ id: 'parent-combined', remaining: 21_660 }),
    ]),
  );
  expect(
    await repo.claimAndReserve({
      ...claim,
      group,
      operationId: 'quota-deferred',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await repo.readCase(other))?.participations).toEqual([]);
  expect((await env.commandDocument()).get('debit')).toEqual(exact);
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
  expect(await repo.readAllowance(scopeId)).toEqual(beforeDeferral);
  const generation = await recoverVerifiedAllowance(repo);
  expect(
    await repo.claimAndReserve({
      ...claim,
      ledgerGeneration: generation,
      group: env.mixedGroup,
      operationId: 'accepted-and-eligible',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await repo.readCase(other))?.participations).toEqual([]);
  expect((await env.commandDocument()).get('debit')).toEqual(exact);
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
  await confirmFreshClaim(env, generation);
});

it('recovers exact group settlement and fences abandoned or stale attempts', async () => {
  const env = await setup();
  await env.register();
  const { repo, lease, db, faults, observations } = env;
  const attempt = await env.reserveAndAuthorize();
  const settle = {
    ...attempt,
    lease,
    operationId: 'settle-ack-lost',
    receipt: physicalReceipt,
    observations,
  };
  const entries = faults.entries;
  faults.enable('lose_ack');
  const proof = confirmed(await repo.settleAttempt(settle));
  expect(faults.entries).toBe(entries + 1);
  expect(faults.readPaths).toEqual(
    expect.arrayContaining([expect.stringMatching(/^screeningOperations\//)]),
  );
  expect(proof).toMatchObject({
    transition: 'settled',
    attemptId: attempt.attemptId,
    outcomes: ['accepted', 'accepted'],
  });
  expect(await repo.settleAttempt(settle)).toEqual({
    kind: 'confirmed',
    value: proof,
  });
  expect(
    await repo.settleAttempt({
      ...settle,
      receipt: {
        ...physicalReceipt,
        receiptDigest: digest('changed response'),
      },
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await repo.confirmDispatch({
      ...attempt,
      lease,
      scopeId,
      ledgerGeneration,
    }),
  ).toBe(false);
  expect(await repo.readAttempt(attempt)).toMatchObject({
    state: 'settled',
    receipt: physicalReceipt,
  });
  expect((await env.commandDocument()).get('debit')).toEqual(exact);
  confirmed(await repo.close({ lease, operationId: 'close-completed' }));
  expect(
    await repo.settleAttempt({ ...settle, operationId: 'late-publication' }),
  ).toMatchObject({ kind: 'refused' });
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
  expect(await env.open('reset').readAllowance(scopeId)).toBeNull();
});

async function verifyContradictorySettlement(
  lowerBound: Omit<ScreeningCharge, 'requests'>,
  debit: ScreeningCharge,
  uncertainLiability: Omit<ScreeningCharge, 'requests'>,
  balances: { input: number; generation: number; combined: number },
) {
  const env = await setup();
  await env.register();
  const { repo, lease, first, second, observations, claim } = env;
  const attempt = await env.reserveAndAuthorize();
  const receipt: ScreeningPhysicalReceiptV3 = {
    ...physicalReceipt,
    metering: {
      kind: 'contradictory',
      exact: { requests: 1 },
      lowerBound,
      unrepresentable: [],
    },
  };
  const input = {
    ...attempt,
    lease,
    observations,
    receipt,
    operationId: 'record-contradiction',
  };
  const proof = confirmed(await repo.settleAttempt(input));
  expect(proof.outcomes).toEqual(['accepted', 'accepted']);
  expect(await repo.readAttempt(attempt)).toMatchObject({
    state: 'settled',
    metering: {
      reservation: charge,
      lowerBound: receipt.metering.lowerBound,
      effectiveDebit: debit,
      uncertainLiability,
    },
  });
  for (const item of [first, second]) {
    expect((await repo.readCase(item))?.accepted).toMatchObject({
      attemptId: attempt.attemptId,
      decision: { outcome: 'maybe', basis: item.basis },
    });
  }
  expect((await env.commandDocument()).get('debit')).toEqual(debit);
  const [quota] = (await env.db.collection('screeningQuota').get()).docs;
  expect(quota?.get('closed')).toBe(true);
  expect(quota?.get('allowance.meters')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'parent-requests', remaining: 11 }),
      expect.objectContaining({ id: 'model-input', remaining: balances.input }),
      expect.objectContaining({
        id: 'model-generation',
        remaining: balances.generation,
      }),
      expect.objectContaining({
        id: 'parent-combined',
        remaining: balances.combined,
      }),
    ]),
  );
  expect(await repo.settleAttempt(input)).toEqual({
    kind: 'confirmed',
    value: proof,
  });
  expect((await env.commandDocument()).get('debit')).toEqual(debit);
  const next = env.fresh;
  confirmed(
    await repo.registerWork({
      ...version,
      identity: next,
      lease,
      operationId: 'register-fresh',
    }),
  );
  env.advance(1_000);
  expect(
    await repo.claimAndReserve({
      ...claim,
      operationId: 'closed-scope',
      group: env.freshGroup,
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await repo.readCase(next))?.participations).toEqual([]);
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(1);
  expect((await env.commandDocument()).get('debit')).toEqual(debit);
  await confirmFreshClaim(env, await recoverVerifiedAllowance(repo));
}

it('closes contradictory meter scope once and preserves consistent credit', async () => {
  await verifyContradictorySettlement(
    { inputTokens: 5_200, completionTokens: 300, combinedTokens: 5_500 },
    {
      requests: 1,
      inputTokens: 5_200,
      completionTokens: 400,
      combinedTokens: 5_500,
    },
    { inputTokens: 0, completionTokens: 100, combinedTokens: 0 },
    { input: 14_800, generation: 1_600, combined: 16_500 },
  );
});

it('closes the dispatch scope for contradictory counters below all reservation bounds', async () => {
  await verifyContradictorySettlement(
    { inputTokens: 4_200, completionTokens: 300, combinedTokens: 4_500 },
    charge,
    { inputTokens: 800, completionTokens: 100, combinedTokens: 900 },
    { input: 15_000, generation: 1_600, combined: 16_600 },
  );
});

it('finalizes a maximum pair within the protected reserve', async () => {
  const env = await setup({ maximumEvidence: true });
  await env.register();
  const { faults, repo, lease, observations, db } = env;
  const attempt = await env.reserveAndAuthorize();
  env.advance(lease.commandDeadlineMs - 4_999);
  let transactionReads = 0;
  faults.afterSdkRead(() => {
    transactionReads += 1;
  });
  const pointReadsBefore = faults.readPaths.length;
  const writesBefore = env.queuedWrites;
  const callbacksBefore = faults.invocations.length;
  const input = {
    ...attempt,
    lease,
    observations,
    receipt: physicalReceipt,
    operationId: 'protected-settle',
  };
  faults.enable('lose_ack');
  const proof = confirmed(await repo.settleAttempt(input));
  expect(faults.invocations.at(-1)).toBe(1);
  expect(proof).toMatchObject({
    transition: 'settled',
    attemptId: attempt.attemptId,
  });
  expect(proof.outcomes).not.toContain('accepted');
  const [path] = faults.readPaths.slice(pointReadsBefore);
  expect(faults.readPaths.slice(pointReadsBefore)).toHaveLength(1);
  expect(path).toMatch(/^screeningOperations\//);
  if (!path) {
    throw new Error(
      'Exact witness was not read after commit acknowledgement failed',
    );
  }
  const witness = await db.doc(path).get();
  expect(witness.data()).toMatchObject({ value: proof });
  expect(
    Buffer.byteLength(canonicalIngestionJson(witness.data()), 'utf8'),
  ).toBeLessThanOrEqual(1_024);
  confirmed(await repo.close({ lease, operationId: 'protected-close' }));
  expect(faults.invocations.slice(callbacksBefore)).toEqual([1, 1]);
  expect(
    transactionReads + faults.readPaths.length - pointReadsBefore,
  ).toBeLessThanOrEqual(12);
  expect(env.queuedWrites - writesBefore).toBeLessThanOrEqual(10);
  const command = await env.commandDocument();
  expect(command.get('storage.finalReads')).toBeGreaterThan(0);
  expect(command.get('storage.finalReads')).toBeLessThan(128);
  expect(command.get('storage.finalWrites')).toBeGreaterThan(0);
  expect(command.get('storage.finalWrites')).toBeLessThan(16);
  expect(command.get('debit')).toEqual(exact);
  const attempts = await db.collection('screeningAttempts').get();
  expect(attempts.size).toBe(1);
  expect(
    Buffer.byteLength(canonicalIngestionJson(attempts.docs[0]?.data()), 'utf8'),
  ).toBeLessThanOrEqual(4_096);
  const work = await db.collection('screeningWork').get();
  expect(work.size).toBe(2);
  for (const document of work.docs) {
    const data = document.data();
    const bytes = Buffer.byteLength(canonicalIngestionJson(data), 'utf8');
    expect(bytes).toBeGreaterThan(4_000);
    expect(bytes).toBeLessThanOrEqual(51_200);
  }
  const reader = env.open();
  for (const [position, identity] of [env.first, env.second].entries()) {
    const expected = env.observations[position];
    expect(await reader.readCase(identity)).toMatchObject({
      accepted: null,
      participations: [
        {
          attemptId: attempt.attemptId,
          ordinal: 1,
          position,
          observation: {
            id: 'p' + String(position + 1),
            rawOutcome: 'maybe',
            present: true,
            structuralValid: true,
            validation: { rawTechnical: expected?.validation.rawTechnical },
          },
        },
      ],
    });
  }
});

it('retains all four substantial pair participations and their accepted generating evidence', async () => {
  const env = await setup({ maximumEvidence: true });
  await env.register();
  const { repo, db, observations, withheld } = env;
  let lease = env.lease;
  const history: string[] = [];
  for (const ordinal of [1, 2, 3, 4]) {
    if (ordinal > 1) {
      env.advance(60_001);
      lease = confirmed(
        await repo.acquire({
          operationId: 'acquire-history-' + String(ordinal),
          ownerToken: 'history-owner-' + String(ordinal),
          logicalCommandId: 'history-command-' + String(ordinal),
          commandLimit,
        }),
      );
    }
    const attempt = await env.reserveAndAuthorize(
      lease,
      'history-' + String(ordinal),
    );
    history.push(attempt.attemptId);
    const final = ordinal === 4;
    // The failed native cleanup keeps the physical response and its evidence.
    // The next command uses the existing B1 cleanup-uncertain continuation.
    const receipt: ScreeningPhysicalReceiptV3 = {
      ...physicalReceipt,
      disposition: final ? 'completed' : 'cleanup_failed',
      receiptDigest: digest(
        'distinct physical history receipt ' + String(ordinal),
      ),
    };
    const proof = confirmed(
      await repo.settleAttempt({
        ...attempt,
        lease,
        operationId: 'settle-history-' + String(ordinal),
        receipt,
        observations: final ? observations : withheld,
      }),
    );
    expect(proof).toMatchObject({
      transition: 'settled',
      attemptId: attempt.attemptId,
    });
    if (final) {
      expect(proof.outcomes).toEqual(['accepted', 'accepted']);
    } else {
      expect(proof.outcomes).not.toContain('accepted');
    }
    confirmed(
      await repo.close({
        lease,
        operationId: 'close-history-' + String(ordinal),
      }),
    );
  }
  const reader = env.open();
  for (const [position, identity] of [env.first, env.second].entries()) {
    const decision = observations[position]?.validation;
    if (decision?.kind !== 'ok') {
      throw new Error('Expected the checked final decision fixture');
    }
    const generated = history.at(-1);
    expect(await reader.readCase(identity)).toMatchObject({
      identity,
      accepted: { attemptId: generated, position, decision: decision.value },
      participations: history.map((attemptId, index) => ({
        attemptId,
        ordinal: index + 1,
        position,
        observation: {
          present: true,
          structuralValid: true,
          rawOutcome: 'maybe',
          validation: {
            rawTechnical: (index === 3 ? observations : withheld)[position]
              ?.validation.rawTechnical,
          },
        },
      })),
    });
  }
  const rows = await db.collection('screeningWork').get();
  expect(rows.size).toBe(2);
  for (const item of rows.docs) {
    const bytes = Buffer.byteLength(
      canonicalIngestionJson(item.data()),
      'utf8',
    );
    expect(bytes).toBeLessThanOrEqual(51_200);
  }
  const physical = await db.collection('screeningAttempts').get();
  expect(physical.docs.map(({ id }) => id).sort()).toEqual(history.toSorted());
  for (const item of physical.docs) {
    expect(
      Buffer.byteLength(canonicalIngestionJson(item.data()), 'utf8'),
    ).toBeLessThanOrEqual(4_096);
  }
  for (const operation of (await db.collection('screeningOperations').get())
    .docs) {
    const value: unknown = operation.get('value');
    if (value && typeof value === 'object' && 'transition' in value) {
      expect(
        Buffer.byteLength(canonicalIngestionJson(operation.data()), 'utf8'),
      ).toBeLessThanOrEqual(1_024);
    }
  }
  expect((await reader.readAllowance(scopeId))?.meters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'parent-requests', remaining: 8 }),
      expect.objectContaining({ id: 'model-input', remaining: 19_040 }),
      expect.objectContaining({ id: 'model-generation', remaining: 1_600 }),
      expect.objectContaining({ id: 'parent-combined', remaining: 20_640 }),
    ]),
  );
});

it('closes the authorized pair when protected settlement did not commit', async () => {
  const env = await setup();
  await env.register();
  const { db, lease, repo, faults } = env;
  const attempt = await env.reserveAndAuthorize();
  env.advance(lease.commandDeadlineMs - 4_999);
  const entries = faults.entries;
  faults.enable('fail_one_commit');
  const unproven = await repo.settleAttempt({
    ...attempt,
    lease,
    operationId: 'protected-precommit-fault',
    observations: env.observations,
    receipt: physicalReceipt,
  });
  expect(unproven).toMatchObject({ kind: 'uncertain' });
  expect(faults.entries).toBe(entries + 1);
  const witness = faults.readPaths.at(-1);
  if (!witness) {
    throw new Error('Expected one exact point read after uncertain settlement');
  }
  expect((await db.doc(witness).get()).exists).toBe(false);
  confirmed(await repo.close({ lease, operationId: 'protected-abandonment' }));
  expect((await env.commandDocument()).get('debit')).toEqual(charge);
  const reader = env.open();
  for (const identity of [env.first, env.second]) {
    expect(await reader.readCase(identity)).toMatchObject({
      accepted: null,
      participations: [{ attemptId: attempt.attemptId, ordinal: 1 }],
    });
  }
  expect(
    await repo.confirmDispatch({
      ...attempt,
      lease,
      scopeId,
      ledgerGeneration,
    }),
  ).toBe(false);
  expect((await db.collection('screeningAttempts').get()).size).toBe(1);
});

it('reclaims a provisional pair but retains authorized ordinals and ambiguous charge', async () => {
  const env = await setup();
  await env.register();
  const { repo, lease, first, second, claim } = env;
  const provisional = confirmed(
    await repo.claimAndReserve({
      ...claim,
      operationId: 'reserve-provisional',
    }),
  );
  expect(provisional.transition).toBe('reserved');
  for (const [position, member] of [first, second].entries()) {
    expect((await repo.readCase(member))?.participations).toMatchObject([
      { position, ordinal: 1, attemptId: provisional.attemptId },
    ]);
  }
  confirmed(await repo.close({ lease, operationId: 'abandon-provisional' }));
  expect((await env.commandDocument()).get('debit')).toEqual({
    requests: 0,
    inputTokens: 0,
    completionTokens: 0,
    combinedTokens: 0,
  });
  for (const member of [first, second]) {
    expect((await repo.readCase(member))?.participations).toEqual([]);
  }

  const next = confirmed(
    await repo.acquire({
      operationId: 'acquire-next',
      ownerToken: 'replacement-owner',
      logicalCommandId: lease.logicalCommandId,
      commandLimit,
    }),
  );
  const unsent = await env.reserveAndAuthorize(next, 'proven-unsent');
  confirmed(
    await repo.settleAttempt({
      ...unsent,
      lease: next,
      operationId: 'prove-unsent',
      observations: [],
      receipt: {
        ...version,
        delivery: 'unsent',
        disposition: 'timeout',
        observedStart: false,
        completion: 'unproven',
        envelope: null,
        metering: {
          kind: 'absent',
          exact: {},
          lowerBound: {},
          unrepresentable: [],
        },
      },
    }),
  );
  for (const item of [first, second]) {
    expect((await repo.readCase(item))?.participations).toMatchObject([
      { ordinal: 1, attemptId: unsent.attemptId },
    ]);
  }
  expect((await env.commandDocument()).get('debit')).toEqual({
    requests: 0,
    inputTokens: 0,
    completionTokens: 0,
    combinedTokens: 0,
  });
  env.advance(1_000);
  const ambiguous = await env.reserveAndAuthorize(next, 'ambiguous');
  expect((await env.commandDocument()).get('debit')).toEqual(charge);
  env.advance(next.expiresAtMs + 1);
  const successor = env.open();
  const successorLease = confirmed(
    await successor.acquire({
      operationId: 'supersede-expired-authority',
      ownerToken: 'successor-with-active-claim',
      logicalCommandId: 'successor-command',
      commandLimit,
    }),
  );
  confirmed(
    await successor.registerWork({
      ...version,
      identity: env.fresh,
      lease: successorLease,
      operationId: 'register-successor-participant',
    }),
  );
  const successorAttempt = await env.reserveAndAuthorize(
    successorLease,
    'successor',
    successor,
    env.freshGroup,
  );
  expect(successorLease.generation).toBeGreaterThan(next.generation);
  const activeAuthority = {
    ...successorAttempt,
    lease: successorLease,
    scopeId,
    ledgerGeneration,
  };
  const active = await successor.readAttempt(successorAttempt);
  const activeRow = await successor.readCase(env.fresh);
  const balance = await successor.readAllowance(scopeId);
  const commandDebits = async () =>
    Object.fromEntries(
      (await env.db.collection('screeningCommands').get()).docs.map((doc) => [
        doc.id,
        doc.get('debit') as unknown,
      ]),
    );
  const beforeLate = await commandDebits();
  expect(active).toMatchObject({ state: 'authorized', charge });
  expect(activeRow?.participations).toMatchObject([
    { ordinal: 1, attemptId: successorAttempt.attemptId },
  ]);
  expect(await successor.confirmDispatch(activeAuthority)).toBe(true);
  for (const item of [first, second]) {
    expect((await successor.readCase(item))?.participations).toMatchObject([
      { ordinal: 1, attemptId: unsent.attemptId },
      { ordinal: 2, attemptId: ambiguous.attemptId },
    ]);
  }
  expect(
    await repo.confirmDispatch({
      ...ambiguous,
      lease: next,
      scopeId,
      ledgerGeneration,
    }),
  ).toBe(false);
  expect(
    await repo.markDispatchAuthorized({
      ...ambiguous,
      lease: next,
      operationId: 'late-authorization',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await repo.settleAttempt({
      ...ambiguous,
      lease: next,
      operationId: 'late-after-abandonment',
      observations: env.observations,
      receipt: physicalReceipt,
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(await commandDebits()).toEqual(beforeLate);
  expect(await successor.readAllowance(scopeId)).toEqual(balance);
  expect(await successor.readAttempt(successorAttempt)).toEqual(active);
  expect(await successor.readCase(env.fresh)).toEqual(activeRow);
  expect(await successor.confirmDispatch(activeAuthority)).toBe(true);
  for (const item of [first, second]) {
    expect((await successor.readCase(item))?.accepted).toBeNull();
  }
});

it('withholds authorization when the command cannot safely finalize the pair', async () => {
  const env = await setup();
  await env.register();
  const { repo, lease, claim, db } = env;
  confirmed(
    await repo.close({ lease, operationId: 'close-before-capacity-fault' }),
  );
  const command = await env.commandDocument();
  // Change only the remaining, valid storage grant in the disposable Emulator.
  await command.ref.update({ 'storage.finalWrites': 0 });
  const reopened = confirmed(
    await repo.acquire({
      operationId: 'acquire-depleted',
      ownerToken: 'depleted-owner',
      logicalCommandId: lease.logicalCommandId,
      commandLimit,
    }),
  );
  const reserve = await repo.claimAndReserve({
    ...claim,
    lease: reopened,
    operationId: 'reserve-under-depleted-grant',
  });
  expect(reserve).toMatchObject({ kind: 'refused' });
  for (const identity of [env.first, env.second]) {
    expect((await repo.readCase(identity))?.participations).toEqual([]);
  }
  expect((await command.ref.get()).get('debit')).toEqual({
    requests: 0,
    inputTokens: 0,
    completionTokens: 0,
    combinedTokens: 0,
  });
  expect((await db.collection('screeningAttempts').get()).size).toBe(0);
});

it('keeps the affected capacity closed when a debit dimension cannot be represented', async () => {
  const env = await setup();
  await env.register();
  const { repo, lease, db, observations } = env;
  const attempt = await env.reserveAndAuthorize();
  const receipt: ScreeningPhysicalReceiptV3 = {
    ...physicalReceipt,
    metering: {
      kind: 'contradictory',
      exact: { requests: 1 },
      lowerBound: { inputTokens: Number.MAX_SAFE_INTEGER, completionTokens: 1 },
      unrepresentable: ['combinedTokens'],
    },
  };
  const input = {
    ...attempt,
    lease,
    receipt,
    observations,
    operationId: 'unrepresentable-debit',
  };
  const proof = confirmed(await repo.settleAttempt(input));
  const persisted = await repo.readAttempt(attempt);
  expect(persisted).toMatchObject({
    state: 'settled',
    receipt,
    metering: {
      reservation: charge,
      effectiveDebit: { inputTokens: Number.MAX_SAFE_INTEGER },
      unrepresentable: ['combinedTokens'],
    },
  });
  expect(persisted?.metering?.exact.combinedTokens).toBeUndefined();
  const [quota] = (await db.collection('screeningQuota').get()).docs;
  expect(quota?.get('closed')).toBe(true);
  expect(
    await repo.confirmDispatch({
      ...attempt,
      lease,
      scopeId,
      ledgerGeneration,
    }),
  ).toBe(false);
  expect(await repo.settleAttempt(input)).toEqual({
    kind: 'confirmed',
    value: proof,
  });
  expect(await repo.readAttempt(attempt)).toEqual(persisted);
});
