import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  completeScreeningCharge,
  emptyScreeningCharge,
  hashIngestionJson,
  loadRuntimeConfig,
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  type ScreeningAllowance,
  type ScreeningCharge,
  type ScreeningMeterWindow,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';
import type {
  ScreeningGroupV3,
  ScreeningLease,
  ScreeningMutation,
  ScreeningRepository,
  ScreeningTarget,
  ScreeningWorkIdentityV3,
} from './contracts.ts';

// Keep the real repository and Firestore transactions. Route the SDK only to
// the verified 8080 fixture project, including when testing the live policy.
vi.mock(import('../client.ts'), async (original) => {
  const client = await original();
  return {
    ...client,
    createFirestore: () =>
      withFixtureTarget(process.env, client.createFirestore),
  };
});

const version = { schemaVersion: 3 } as const;
const origin = Date.UTC(2026, 11, 12, 12);
const expiry = origin + 300_000;
const generation = 'b2-ledger-001';
const grantId = 'b2-grant-001';
const scopeId = 'synthetic-b2-quota';
const datasetId = '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94';
const charge = {
  requests: 1,
  inputTokens: 500,
  completionTokens: 100,
  combinedTokens: 600,
};
const exact = {
  requests: 1,
  inputTokens: 50,
  completionTokens: 25,
  combinedTokens: 75,
};
const over = {
  requests: 1,
  inputTokens: 700,
  completionTokens: 80,
  combinedTokens: 780,
};
const limits = {
  requests: 4,
  inputTokens: 4_000,
  completionTokens: 800,
  combinedTokens: 4_800,
};
const completed: ScreeningPhysicalReceiptV3 = {
  ...version,
  delivery: 'responded',
  observedStart: true,
  completion: 'evidenced',
  envelope: 'attributable',
  disposition: 'completed',
  metering: { kind: 'reliable', exact, lowerBound: {}, unrepresentable: [] },
};
const uncertain: ScreeningPhysicalReceiptV3 = {
  ...version,
  delivery: 'possible',
  observedStart: true,
  completion: 'unproven',
  envelope: null,
  disposition: 'transport_failure',
  metering: { kind: 'absent', exact: {}, lowerBound: {}, unrepresentable: [] },
};
const rateLimited: ScreeningPhysicalReceiptV3 = {
  ...uncertain,
  delivery: 'responded',
  disposition: 'refused',
  status: 429,
  retryAfterMs: 15_000,
};
type LocalMeter = ScreeningMeterWindow & {
  readonly localAuthorizationId: string;
  readonly localAuthorizationCeiling: number;
};
type TestMeter = ScreeningMeterWindow &
  Partial<
    Pick<LocalMeter, 'localAuthorizationId' | 'localAuthorizationCeiling'>
  >;
type TestAllowance = Omit<ScreeningAllowance, 'meters'> & {
  readonly meters: readonly TestMeter[];
};

function providerMeter(
  id: string,
  unit: ScreeningMeterWindow['unit'],
  remaining: number,
): ScreeningMeterWindow {
  return {
    id,
    unit,
    remaining,
    startsAtMs: origin,
    endsAtMs: origin + 900_000,
  };
}

function localMeter(
  id: string,
  unit: ScreeningMeterWindow['unit'],
  ceiling: number,
): LocalMeter {
  return {
    id,
    unit,
    startsAtMs: origin,
    endsAtMs: expiry,
    remaining: ceiling,
    localAuthorizationId: grantId,
    localAuthorizationCeiling: ceiling,
  };
}

const providerMeters = [
  providerMeter('provider-requests', 'requests', 20),
  providerMeter('provider-tokens', 'combinedTokens', 20_000),
];
const localRequests = localMeter('local-requests', 'requests', 2);
const localTokens = localMeter('local-tokens', 'combinedTokens', 1_200);
const providerAllowance = {
  scopeId,
  generation,
  nextEligibleAtMs: origin,
  meters: providerMeters,
} satisfies TestAllowance;
const localAllowance = {
  ...providerAllowance,
  meters: [...providerMeters, localRequests, localTokens],
} satisfies TestAllowance;

function policy(allowance: TestAllowance) {
  return allowance.meters.map(({ remaining: _, ...meter }) => ({
    ...meter,
    safetyMargin: 0,
  }));
}

function confirmed<T>(result: ScreeningMutation<T>): T {
  if (result.kind === 'confirmed') {
    return result.value;
  }
  const reason = result.kind === 'refused' ? result.reason : 'uncertain';
  throw new Error('Expected confirmed transaction, got ' + reason);
}

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function basisForCase() {
  const profile = candidateProfileSchema.parse(fixture('profile.json'));
  const inputs = fixture('tuning.b2-anchors-v1.inputs.json');
  if (
    !inputs ||
    typeof inputs !== 'object' ||
    !('cases' in inputs) ||
    !Array.isArray(inputs.cases)
  ) {
    throw new Error('Expected the synthetic anchor catalog');
  }
  const first: unknown = inputs.cases[0];
  if (!first || typeof first !== 'object' || !('vacancy' in first)) {
    throw new Error('Expected the first synthetic vacancy');
  }
  const basis = prepareScreeningBasis(
    profile,
    screeningVacancyInputSchema.parse(first.vacancy),
  );
  if (basis.kind !== 'ok') {
    throw new Error('Expected a valid synthetic case basis');
  }
  return basis.value.identity;
}

async function setup() {
  const fixtureConfig = withFixtureTarget(process.env, (config) => config);
  await probeEmulator(assertLocalEmulatorTarget(fixtureConfig));
  await resetEmulatorDatabase(fixtureConfig);
  const db = createFirestore(fixtureConfig);
  onTestFinished(() => db.terminate());
  const basis = basisForCase();
  let utc = origin;
  const evaluationEnv = {
    GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
  };
  const config = {
    offline: loadRuntimeConfig({
      ...evaluationEnv,
      JOBSCOUT_ENV: 'test',
      JOBSCOUT_PROVIDER_MODE: 'offline',
    }),
    live: loadRuntimeConfig({
      ...evaluationEnv,
      JOBSCOUT_ENV: 'local',
      JOBSCOUT_PROVIDER_MODE: 'live_integration',
      JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '4',
      JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '4800',
    }),
  };
  function open(
    mode: 'live' | 'offline' = 'live',
    continuity: ScreeningTarget['store']['continuity'] = 'current',
  ) {
    const repository = createScreeningRepository(
      {
        role: 'evaluation',
        config: config[mode],
        datasetId,
        store: {
          continuity,
          processId: 'isolated-test-process',
          volumeId: 'isolated-test-volume',
          hubUrl: 'http://127.0.0.1:4400',
        },
      },
      {
        now: () => utc - origin,
        utcNow: () => utc,
        signal: new AbortController().signal,
      },
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  async function persistedQuota() {
    const ref = db
      .collection('screeningQuota')
      .doc(hashIngestionJson(['evaluation', scopeId]));
    return ref.get();
  }
  async function commandDebit(logicalCommandId: string): Promise<unknown> {
    const namespace = hashIngestionJson([
      'screening-v1',
      'evaluation',
      evaluationEnv.GOOGLE_CLOUD_PROJECT,
      datasetId,
    ]);
    const doc = await db
      .collection('screeningCommands')
      .doc(hashIngestionJson([namespace, logicalCommandId]))
      .get();
    return doc.get('debit');
  }
  return {
    open,
    db,
    basis,
    persistedQuota,
    commandDebit,
    reset: () => resetEmulatorDatabase(fixtureConfig),
    setTime(time: number) {
      utc = time;
    },
  };
}

type TestStore = Awaited<ReturnType<typeof setup>>;

async function recover(
  repo: ScreeningRepository,
  operationId: string,
  allowance: TestAllowance,
  verify: () => Promise<boolean> = () => Promise.resolve(true),
) {
  return repo.recoverAllowance({ operationId, allowance, verify });
}

async function campaign(
  test: TestStore,
  repo: ScreeningRepository,
  name: string,
  ledgerGeneration = generation,
) {
  const lease = confirmed(
    await repo.acquire({
      operationId: 'acquire-' + name,
      ownerToken: 'owner-' + name,
      logicalCommandId: name,
      commandLimit: limits,
    }),
  );
  const request = hashIngestionJson(['synthetic-request', name]);
  const legacyIdentity = {
    campaignId: name,
    caseId: 'synthetic-anchor',
    campaignDigest: hashIngestionJson(name),
    caseDigest: test.basis.inputHash,
    basis: test.basis,
    requestDigest: request,
  };
  const identity: ScreeningWorkIdentityV3 = {
    ...version,
    campaignId: name,
    caseId: 'synthetic-anchor',
    campaignDigest: legacyIdentity.campaignDigest,
    caseDigest: legacyIdentity.caseDigest,
    basis: test.basis,
  };
  const group: ScreeningGroupV3 = {
    members: [{ identity, position: 0, localId: 'p1' }],
    requestDigest: request,
    captureDigest: hashIngestionJson(['synthetic-capture', name]),
    bodyDigest: hashIngestionJson(['synthetic-body', name]),
  };
  const ownership = { lease, scopeId, ledgerGeneration };
  return {
    lease,
    group,
    identity,
    legacyIdentity,
    register: async () =>
      confirmed(
        await repo.registerWork({
          ...version,
          identity,
          lease,
          operationId: 'register-' + name,
        }),
      ),
    registerHistorical: async () =>
      confirmed(
        await repo.registerWork({
          identity: legacyIdentity,
          lease,
          operationId: 'historical-register-' + name,
        }),
      ),
    reserve: (operationId: string, meterPolicy?: ReturnType<typeof policy>) =>
      repo.claimAndReserve({
        ...version,
        ...ownership,
        group,
        charge,
        operationId,
        ...(meterPolicy ? { meterPolicy } : {}),
      }),
    reserveHistorical: (
      operationId: string,
      meterPolicy?: ReturnType<typeof policy>,
    ) =>
      repo.claimAndReserve({
        ...ownership,
        identity: legacyIdentity,
        charge,
        operationId,
        ...(meterPolicy ? { meterPolicy } : {}),
      }),
    close: async () => {
      confirmed(await repo.close({ lease, operationId: 'close-' + name }));
    },
  };
}

async function reservedAttempt(
  work: Awaited<ReturnType<typeof campaign>>,
  allowance: TestAllowance = localAllowance,
) {
  const reserved = confirmed(
    await work.reserve(
      'reserve-' + work.identity.campaignId,
      policy(allowance),
    ),
  );
  expect(reserved.transition).toBe('reserved');
  if (!reserved.attemptId) {
    throw new Error('A confirmed reservation must identify its attempt');
  }
  return { ...version, attemptId: reserved.attemptId, group: work.group };
}

async function authorize(
  repo: ScreeningRepository,
  attempt: Awaited<ReturnType<typeof reservedAttempt>>,
  lease: ScreeningLease,
) {
  confirmed(
    await repo.markDispatchAuthorized({
      ...attempt,
      lease,
      operationId: 'authorize-' + attempt.attemptId,
    }),
  );
  expect(
    await repo.confirmDispatch({
      ...attempt,
      lease,
      scopeId,
      ledgerGeneration: generation,
      expectedCharge: charge,
    }),
  ).toBe(true);
}

async function settle(
  repo: ScreeningRepository,
  attempt: Awaited<ReturnType<typeof reservedAttempt>>,
  lease: ScreeningLease,
  receipt: ScreeningPhysicalReceiptV3,
) {
  confirmed(
    await repo.settleAttempt({
      ...attempt,
      lease,
      receipt,
      observations:
        receipt.envelope === null
          ? []
          : [
              {
                id: 'p1',
                present: false,
                structuralValid: false,
                rawOutcome: null,
                validation: null,
                factualEvidence: [],
              },
            ],
      operationId: 'settle-' + attempt.attemptId,
    }),
  );
  const record = await repo.readAttempt(attempt);
  expect(record?.state).toBe('settled');
  return record?.metering;
}

function balances(allowance: ScreeningAllowance | null) {
  return allowance?.meters.map(({ id, remaining }) => [id, remaining]);
}

function historicalFingerprint(allowance: ScreeningAllowance) {
  return hashIngestionJson([
    allowance.scopeId,
    allowance.generation,
    allowance.meters.map(({ id, unit, startsAtMs, endsAtMs }) => [
      id,
      unit,
      startsAtMs,
      endsAtMs,
    ]),
  ]);
}

it('requires separate verification for a first local grant without measured provider headroom', async () => {
  const test = await setup();
  const repo = test.open();
  const opening = { ...localAllowance, meters: [localRequests, localTokens] };
  const missingEvidence = vi.fn(() => Promise.resolve(false));
  expect(
    await recover(repo, 'no-opening-evidence', opening, missingEvidence),
  ).toMatchObject({
    kind: 'refused',
  });
  expect(await repo.readAllowance(scopeId)).toBeNull();
  const independentApproval = vi.fn(() => Promise.resolve(true));
  confirmed(
    await recover(repo, 'verified-first-grant', opening, independentApproval),
  );
  expect(independentApproval).toHaveBeenCalledOnce();
  const work = await campaign(test, repo, 'local-only');
  await work.register();
  await reservedAttempt(work, opening);
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['local-requests', 1],
    ['local-tokens', 600],
  ]);
});

it('preserves and exhausts one local grant across commands', async () => {
  const test = await setup();
  const firstRepository = test.open();
  const approved = vi.fn(() => Promise.resolve(true));
  confirmed(
    await recover(
      firstRepository,
      'first-explicit-grant',
      localAllowance,
      approved,
    ),
  );
  expect(approved).toHaveBeenCalledOnce();
  expect(await firstRepository.readAllowance(scopeId)).toStrictEqual(
    localAllowance,
  );

  const first = await campaign(test, firstRepository, 'first-campaign');
  await first.register();
  const attempt = await reservedAttempt(first);
  expect(balances(await firstRepository.readAllowance(scopeId))).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_400],
    ['local-requests', 1],
    ['local-tokens', 600],
  ]);
  const fingerprint: unknown = (
    await test.db.collection('screeningAttempts').doc(attempt.attemptId).get()
  ).get('meterFingerprint');
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(fingerprint).not.toBe(historicalFingerprint(localAllowance));
  await authorize(firstRepository, attempt, first.lease);
  expect(
    await settle(firstRepository, attempt, first.lease, completed),
  ).toMatchObject({
    reservation: charge,
    effectiveDebit: exact,
    uncertainLiability: emptyScreeningCharge,
  });
  expect(await test.commandDebit(first.lease.logicalCommandId)).toEqual(exact);
  await first.close();
  await firstRepository.dispose();

  test.setTime(origin + 60_000);
  const restarted = test.open();
  const before = await restarted.readAllowance(scopeId);
  expect(balances(before)).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_925],
    ['local-requests', 1],
    ['local-tokens', 1_125],
  ]);
  const second = await campaign(test, restarted, 'second-campaign');
  await second.register();
  const secondAttempt = await reservedAttempt(second);
  expect(
    (
      await test.db
        .collection('screeningAttempts')
        .doc(secondAttempt.attemptId)
        .get()
    ).get('meterFingerprint'),
  ).toBe(fingerprint);
  expect(balances(await restarted.readAllowance(scopeId))).toEqual([
    ['provider-requests', 18],
    ['provider-tokens', 19_325],
    ['local-requests', 0],
    ['local-tokens', 525],
  ]);
  await authorize(restarted, secondAttempt, second.lease);
  expect(
    await settle(restarted, secondAttempt, second.lease, uncertain),
  ).toMatchObject({
    reservation: charge,
    effectiveDebit: charge,
    uncertainLiability: charge,
  });
  await second.close();
  test.setTime(origin + 120_000);
  const exhausted = await campaign(test, restarted, 'exhaustion-check');
  await exhausted.register();
  expect(
    await exhausted.reserve('reserve-exhausted', policy(localAllowance)),
  ).toMatchObject({ kind: 'refused' });
  expect(await restarted.readCase(exhausted.identity)).toMatchObject({
    participations: [],
  });
  expect((await test.db.collection('screeningAttempts').get()).size).toBe(2);
  expect(await test.commandDebit(exhausted.lease.logicalCommandId)).toEqual(
    emptyScreeningCharge,
  );
  expect(balances(await restarted.readAllowance(scopeId))).toEqual([
    ['provider-requests', 18],
    ['provider-tokens', 19_325],
    ['local-requests', 0],
    ['local-tokens', 525],
  ]);
  await exhausted.close();

  const settledAllowance: TestAllowance = {
    ...localAllowance,
    nextEligibleAtMs: origin + 61_000,
    meters: [
      providerMeter('provider-requests', 'requests', 18),
      providerMeter('provider-tokens', 'combinedTokens', 19_325),
      { ...localRequests, remaining: 0 },
      { ...localTokens, remaining: 525 },
    ],
  };
  const revised = { ...settledAllowance, generation: 'b2-ledger-002' };
  const [providerRequests, providerTokens, currentRequests, currentTokens] =
    settledAllowance.meters;
  if (
    !providerRequests ||
    !providerTokens ||
    !currentRequests ||
    !currentTokens
  ) {
    throw new Error('Expected both local rows and both provider rows');
  }
  for (const [reason, meters] of [
    [
      'remaining-increase',
      [
        providerRequests,
        providerTokens,
        currentRequests,
        { ...currentTokens, remaining: 526 },
      ],
    ],
    [
      'ceiling-increase',
      [
        providerRequests,
        providerTokens,
        currentRequests,
        { ...currentTokens, localAuthorizationCeiling: 1_201 },
      ],
    ],
    [
      'validity-extension',
      [
        providerRequests,
        providerTokens,
        currentRequests,
        { ...currentTokens, endsAtMs: expiry + 1_000 },
      ],
    ],
    ['remove-local-row', [providerRequests, providerTokens, currentTokens]],
    ['remove-all-local-rows', [providerRequests, providerTokens]],
    [
      'rename-local-row',
      [
        providerRequests,
        providerTokens,
        currentRequests,
        { ...currentTokens, id: 'renamed-tokens' },
      ],
    ],
    [
      'replace-local-row',
      [
        providerRequests,
        providerTokens,
        currentRequests,
        { ...currentTokens, unit: 'inputTokens' as const },
      ],
    ],
  ] as const) {
    expect(
      await recover(restarted, 'reenroll-' + reason, { ...revised, meters }),
      reason,
    ).toMatchObject({ kind: 'refused' });
    expect(await restarted.readAllowance(scopeId), reason).toStrictEqual(
      settledAllowance,
    );
  }
});

it.each(['offline', 'live'] as const)(
  'refuses unauthorized direct reservations in %s mode',
  async (mode) => {
    const test = await setup();
    const repo = test.open(mode);
    confirmed(await recover(repo, 'explicit-grant', localAllowance));
    const work = await campaign(test, repo, 'policy-check');
    await work.register();
    await work.registerHistorical();
    const matching = policy(localAllowance);
    for (const [label, attemptPolicy] of [
      ['no-policy', undefined],
      ['matching-policy', matching],
    ] as const) {
      const result = await work.reserveHistorical(
        'historical-' + label,
        attemptPolicy,
      );
      expect(result, 'historical ' + label).toMatchObject({ kind: 'refused' });
    }
    const {
      localAuthorizationCeiling: _,
      localAuthorizationId: _id,
      ...providerBasis
    } = localTokens;
    const otherGrant = {
      ...localAllowance,
      meters: [
        ...providerMeters,
        { ...localRequests, localAuthorizationId: 'b2-grant-002' },
        { ...localTokens, localAuthorizationId: 'b2-grant-002' },
      ],
    };
    const otherCeiling = {
      ...localAllowance,
      meters: [
        ...providerMeters,
        localRequests,
        { ...localTokens, localAuthorizationCeiling: 1_201 },
      ],
    };
    const otherBasis = {
      ...localAllowance,
      meters: [...providerMeters, localRequests, providerBasis],
    };
    const policies = [
      ['no-policy', undefined],
      ...(mode === 'offline'
        ? [['matching-policy', matching] as const]
        : [
            ['different-basis', policy(otherBasis)] as const,
            ['different-grant', policy(otherGrant)] as const,
            ['different-ceiling', policy(otherCeiling)] as const,
            ['incomplete-policy', matching.slice(0, -1)] as const,
          ]),
    ] as const;
    for (const [label, attemptPolicy] of policies) {
      expect(
        await work.reserve('v3-' + label, attemptPolicy),
        label,
      ).toMatchObject({ kind: 'refused' });
      expect(await repo.readAllowance(scopeId), label).toStrictEqual(
        localAllowance,
      );
      expect(
        await test.commandDebit(work.lease.logicalCommandId),
        label,
      ).toEqual(emptyScreeningCharge);
    }
    expect(await repo.readCase(work.legacyIdentity)).toMatchObject({
      attempts: [],
    });
    expect(await repo.readCase(work.identity)).toMatchObject({
      participations: [],
    });
    expect((await test.db.collection('screeningAttempts').get()).size).toBe(0);
  },
);

it('preserves historical provider-backed reservations and their fingerprint', async () => {
  const test = await setup();
  const repo = test.open('offline');
  confirmed(await recover(repo, 'provider-only', providerAllowance));
  const work = await campaign(test, repo, 'historical-control');
  await work.registerHistorical();
  const reserved = confirmed(
    await work.reserveHistorical('historical-reserve'),
  );
  const attempt = {
    lease: work.lease,
    identity: work.legacyIdentity,
    attemptId: reserved.id,
  };
  const stored = await test.db
    .collection('screeningAttempts')
    .doc(reserved.id)
    .get();
  expect(stored.get('entry.meterFingerprint')).toBe(
    historicalFingerprint(providerAllowance),
  );
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_400],
  ]);
  confirmed(
    await repo.markDispatchAuthorized({
      ...attempt,
      operationId: 'historical-authorize',
    }),
  );
  expect(
    await repo.confirmDispatch({
      ...attempt,
      scopeId,
      ledgerGeneration: generation,
    }),
  ).toBe(true);
  confirmed(
    await repo.settleAttempt({
      ...attempt,
      operationId: 'historical-settle',
      settlement: {
        kind: 'permanent',
        delivery: 'responded',
        usage: exact,
        rawOutcome: null,
      },
    }),
  );
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_925],
  ]);
  expect(await test.commandDebit(work.lease.logicalCommandId)).toEqual(exact);
  await work.close();

  test.setTime(origin + 60_000);
  const grouped = await campaign(test, repo, 'historical-provider-v3');
  await grouped.register();
  const groupAttempt = await reservedAttempt(grouped, providerAllowance);
  const storedGroup = await test.db
    .collection('screeningAttempts')
    .doc(groupAttempt.attemptId)
    .get();
  expect(storedGroup.get('meterFingerprint')).toBe(
    historicalFingerprint(providerAllowance),
  );
  await authorize(repo, groupAttempt, grouped.lease);
  expect(
    await settle(repo, groupAttempt, grouped.lease, completed),
  ).toMatchObject({
    effectiveDebit: exact,
    uncertainLiability: emptyScreeningCharge,
  });
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['provider-requests', 18],
    ['provider-tokens', 19_850],
  ]);
});

it('binds the reserved attempt to the original local grant ID and ceiling', async () => {
  const test = await setup();
  const repo = test.open();
  confirmed(await recover(repo, 'explicit-grant', localAllowance));
  const work = await campaign(test, repo, 'fingerprint-check');
  await work.register();
  const attempt = await reservedAttempt(work);
  const quota = await test.persistedQuota();
  const reserved = {
    ...localAllowance,
    meters: [
      providerMeter('provider-requests', 'requests', 19),
      providerMeter('provider-tokens', 'combinedTokens', 19_400),
      { ...localRequests, remaining: 1 },
      { ...localTokens, remaining: 600 },
    ],
  };
  expect(await repo.readAllowance(scopeId)).toMatchObject({
    meters: reserved.meters,
  });
  for (const [field, meters] of [
    [
      'grant-id',
      reserved.meters.map((meter) =>
        'localAuthorizationId' in meter
          ? { ...meter, localAuthorizationId: 'b2-grant-002' }
          : meter,
      ),
    ],
    [
      'ceiling',
      reserved.meters.map((meter) =>
        meter.id === localTokens.id
          ? { ...meter, localAuthorizationCeiling: 1_201 }
          : meter,
      ),
    ],
  ] as const) {
    await quota.ref.update({ 'allowance.meters': meters });
    expect(
      await repo.markDispatchAuthorized({
        ...attempt,
        lease: work.lease,
        operationId: 'changed-' + field,
      }),
      field,
    ).toMatchObject({ kind: 'refused' });
    expect(
      await repo.confirmDispatch({
        ...attempt,
        lease: work.lease,
        scopeId,
        ledgerGeneration: generation,
      }),
      field,
    ).toBe(false);
    expect(await repo.readAttempt(attempt), field).toMatchObject({
      state: 'reserved',
    });
  }
  await quota.ref.update({ 'allowance.meters': reserved.meters });
  await authorize(repo, attempt, work.lease);
});

it('refuses a new reservation at local expiry with provider capacity still available', async () => {
  const test = await setup();
  const repo = test.open();
  confirmed(await recover(repo, 'dated-grant', localAllowance));
  test.setTime(expiry);
  const work = await campaign(test, repo, 'expiry-check');
  await work.register();
  expect(await work.reserve('expired', policy(localAllowance))).toMatchObject({
    kind: 'refused',
  });
  expect(await repo.readAllowance(scopeId)).toStrictEqual(localAllowance);
  expect(await repo.readCase(work.identity)).toMatchObject({
    participations: [],
  });
  expect((await test.db.collection('screeningAttempts').get()).size).toBe(0);
});

it('retains uncertainty and closes on over-reservation usage', async () => {
  const test = await setup();
  const repo = test.open();
  const opening = {
    ...localAllowance,
    meters: [
      ...providerMeters,
      localMeter('local-requests', 'requests', 5),
      localMeter('local-tokens', 'combinedTokens', 2_500),
    ],
  };
  confirmed(await recover(repo, 'explicit-grant', opening));
  const expected = [
    {
      name: 'exact',
      receipt: completed,
      effectiveDebit: exact,
      liability: emptyScreeningCharge,
      tokens: 2_425,
      provider: 19_925,
    },
    {
      name: 'uncertain',
      receipt: uncertain,
      effectiveDebit: charge,
      liability: charge,
      tokens: 1_825,
      provider: 19_325,
    },
    {
      name: 'over-bound',
      receipt: {
        ...completed,
        metering: { ...completed.metering, exact: over },
      },
      effectiveDebit: over,
      liability: emptyScreeningCharge,
      tokens: 1_045,
      provider: 18_545,
    },
  ] satisfies readonly {
    name: string;
    receipt: ScreeningPhysicalReceiptV3;
    effectiveDebit: ScreeningCharge;
    liability: ScreeningCharge;
    tokens: number;
    provider: number;
  }[];
  for (const [index, scenario] of expected.entries()) {
    test.setTime(origin + index * 60_000);
    const work = await campaign(test, repo, scenario.name);
    await work.register();
    const attempt = await reservedAttempt(work, opening);
    await authorize(repo, attempt, work.lease);
    expect(
      await settle(repo, attempt, work.lease, scenario.receipt),
      scenario.name,
    ).toMatchObject({
      effectiveDebit: scenario.effectiveDebit,
      uncertainLiability: scenario.liability,
    });
    expect(
      await test.commandDebit(work.lease.logicalCommandId),
      scenario.name,
    ).toEqual(scenario.effectiveDebit);
    expect(balances(await repo.readAllowance(scopeId)), scenario.name).toEqual([
      ['provider-requests', 19 - index],
      ['provider-tokens', scenario.provider],
      ['local-requests', 4 - index],
      ['local-tokens', scenario.tokens],
    ]);
    await work.close();
  }
  expect((await test.persistedQuota()).get('closed')).toBe(true);
  test.setTime(origin + 180_000);
  const after = await campaign(test, repo, 'scope-closed');
  await after.register();
  expect(
    await after.reserve('no-new-attempt-on-closed-scope', policy(opening)),
  ).toMatchObject({ kind: 'refused' });
  expect(await repo.readCase(after.identity)).toMatchObject({
    participations: [],
  });
  expect(await test.commandDebit(after.lease.logicalCommandId)).toEqual(
    emptyScreeningCharge,
  );
  expect((await test.db.collection('screeningAttempts').get()).size).toBe(3);
});

it('closes the local scope on contradictory evidence below every reservation bound', async () => {
  const test = await setup();
  const repo = test.open();
  confirmed(await recover(repo, 'explicit-grant', localAllowance));
  const work = await campaign(test, repo, 'contradictory-usage');
  await work.register();
  const attempt = await reservedAttempt(work);
  await authorize(repo, attempt, work.lease);
  const receipt: ScreeningPhysicalReceiptV3 = {
    ...completed,
    metering: {
      kind: 'contradictory',
      exact: { requests: 1 },
      lowerBound: { inputTokens: 50, completionTokens: 25, combinedTokens: 75 },
      unrepresentable: [],
    },
  };
  expect(await settle(repo, attempt, work.lease, receipt)).toMatchObject({
    effectiveDebit: charge,
    uncertainLiability: {
      inputTokens: 450,
      completionTokens: 75,
      combinedTokens: 525,
    },
  });
  expect((await test.persistedQuota()).get('closed')).toBe(true);
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_400],
    ['local-requests', 1],
    ['local-tokens', 600],
  ]);
  await work.close();
  test.setTime(origin + 60_000);
  const after = await campaign(test, repo, 'after-contradiction');
  await after.register();
  expect(
    await after.reserve('contradictory-scope-closed', policy(localAllowance)),
  ).toMatchObject({ kind: 'refused' });
  expect((await test.db.collection('screeningAttempts').get()).size).toBe(1);
});

it('preserves a prior uncertain debit and cooldown when enrolling a distinct grant', async () => {
  const test = await setup();
  const repo = test.open();
  confirmed(await recover(repo, 'explicit-original-grant', localAllowance));
  const work = await campaign(test, repo, 'prior-liability');
  await work.register();
  const attempt = await reservedAttempt(work);
  await authorize(repo, attempt, work.lease);
  expect(await settle(repo, attempt, work.lease, rateLimited)).toMatchObject({
    effectiveDebit: charge,
    uncertainLiability: charge,
  });
  await work.close();
  const next = {
    ...localAllowance,
    generation: 'b2-ledger-002',
    nextEligibleAtMs: origin + 15_000,
    meters: [
      providerMeter('provider-requests', 'requests', 19),
      providerMeter('provider-tokens', 'combinedTokens', 19_400),
      { ...localRequests, localAuthorizationId: 'b2-grant-002' },
      { ...localTokens, localAuthorizationId: 'b2-grant-002' },
    ],
  };
  expect(
    await recover(repo, 'new-grant-without-cooldown', {
      ...next,
      nextEligibleAtMs: origin,
    }),
  ).toMatchObject({ kind: 'refused' });
  confirmed(await recover(repo, 'verified-distinct-grant', next));
  expect(await repo.readAllowance(scopeId)).toStrictEqual(next);
  expect(await repo.readAttempt(attempt)).toMatchObject({
    state: 'settled',
    metering: { effectiveDebit: charge, uncertainLiability: charge },
  });
  test.setTime(origin + 60_000);
  const nextWork = await campaign(
    test,
    repo,
    'distinct-grant',
    next.generation,
  );
  await nextWork.register();
  await reservedAttempt(nextWork, next);
  expect(balances(await repo.readAllowance(scopeId))).toEqual([
    ['provider-requests', 18],
    ['provider-tokens', 18_800],
    ['local-requests', 1],
    ['local-tokens', 600],
  ]);
});

it('recovers a lost local grant only at independently supported remaining amounts', async () => {
  const test = await setup();
  const repo = test.open();
  confirmed(await recover(repo, 'explicit-original-grant', localAllowance));
  const work = await campaign(test, repo, 'prior-possible-debit');
  await work.register();
  const attempt = await reservedAttempt(work);
  await authorize(repo, attempt, work.lease);
  const settled = await settle(repo, attempt, work.lease, rateLimited);
  expect(settled).toMatchObject({
    effectiveDebit: charge,
    uncertainLiability: charge,
  });
  if (!settled) {
    throw new Error('Expected the prior possible debit in the attempt journal');
  }
  const priorDebit = completeScreeningCharge(settled.effectiveDebit, charge);
  await work.close();
  await repo.dispose();
  await test.reset();
  test.setTime(origin + 1_000);
  const recovered = test.open('live', 'reset');
  expect((await test.persistedQuota()).exists).toBe(false);
  expect(await recovered.readAllowance(scopeId)).toBeNull();
  expect(await recovered.readAttempt(attempt)).toBeNull();

  const proposal = { ...localAllowance, generation: 'b2-ledger-after-loss' };
  const supported = {
    ...proposal,
    nextEligibleAtMs: origin + 15_000,
    meters: localAllowance.meters.map((meter) => ({
      ...meter,
      remaining: meter.remaining - priorDebit[meter.unit],
    })),
  };
  const verifyExactProposal = (proposed: TestAllowance) =>
    vi.fn(() =>
      Promise.resolve(
        hashIngestionJson(proposed) === hashIngestionJson(supported),
      ),
    );
  const unsupported = verifyExactProposal(proposal);
  expect(
    await recover(recovered, 'unsupported-credit', proposal, unsupported),
  ).toMatchObject({ kind: 'refused' });
  expect(unsupported).toHaveBeenCalledOnce();
  expect((await test.persistedQuota()).exists).toBe(false);
  expect(await recovered.readAllowance(scopeId)).toBeNull();

  const verified = verifyExactProposal(supported);
  confirmed(
    await recover(
      recovered,
      'verified-conservative-recovery',
      supported,
      verified,
    ),
  );
  expect(verified).toHaveBeenCalledOnce();
  expect(await recovered.readAllowance(scopeId)).toStrictEqual(supported);
  expect(await recovered.readAttempt(attempt)).toBeNull();
  expect(balances(await recovered.readAllowance(scopeId))).toEqual([
    ['provider-requests', 19],
    ['provider-tokens', 19_400],
    ['local-requests', 1],
    ['local-tokens', 600],
  ]);
  test.setTime(origin + 60_000);
  const next = await campaign(
    test,
    recovered,
    'after-verified-loss-recovery',
    supported.generation,
  );
  await next.register();
  await reservedAttempt(next, supported);
  expect(balances(await recovered.readAllowance(scopeId))).toEqual([
    ['provider-requests', 18],
    ['provider-tokens', 18_800],
    ['local-requests', 0],
    ['local-tokens', 0],
  ]);
});
