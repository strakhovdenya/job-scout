import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  hashIngestionJson,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  screeningVacancyInputSchema,
  validateScreeningDecisionV3,
  type Result,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import { expect, it, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningMutation,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';

const version = { schemaVersion: 3 } as const;
const origin = Date.parse('2026-04-04T12:00:00Z');
const scopeId = 'synthetic-review-scope';
const ledgerGeneration = 'synthetic-review-ledger';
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
const completed: ScreeningPhysicalReceiptV3 = {
  ...version,
  delivery: 'responded',
  observedStart: true,
  completion: 'evidenced',
  envelope: 'attributable',
  disposition: 'completed',
  metering: { kind: 'reliable', exact, lowerBound: {}, unrepresentable: [] },
};
const unknownUsage = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
} as const;

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function ok<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Expected valid synthetic screening data');
  }
  return result.value;
}

function committed<T>(result: ScreeningMutation<T>): T {
  if (result.kind !== 'confirmed') {
    throw new Error('Expected committed fixture mutation, got ' + result.kind);
  }
  return result.value;
}

async function setup() {
  const config = withFixtureTarget(process.env, (target) => target);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  let utc = origin;
  let now = 0;
  const repo = createScreeningRepository(
    {
      role: 'fixtures',
      config,
      datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
      store: {
        processId: 'synthetic-review-process',
        volumeId: 'synthetic-review-volume',
        hubUrl: 'http://127.0.0.1:4400',
        continuity: 'current',
      },
    },
    { utcNow: () => utc, now: () => now, signal: new AbortController().signal },
  );
  onTestFinished(() => repo.dispose());
  const profile = candidateProfileSchema.parse(fixture('profile.json'));
  const input = fixture('held-out.inputs.json');
  if (
    typeof input !== 'object' ||
    input === null ||
    !('cases' in input) ||
    !Array.isArray(input.cases)
  ) {
    throw new Error('Missing synthetic case inputs');
  }
  const first: unknown = input.cases[0];
  if (typeof first !== 'object' || first === null || !('vacancy' in first)) {
    throw new Error('Missing synthetic vacancy');
  }
  const basis = ok(
    prepareScreeningBasis(
      profile,
      screeningVacancyInputSchema.parse(first.vacancy),
    ),
  );
  const context = ok(prepareScreeningContextV3(profile, [basis]));
  const validation = validateScreeningDecisionV3(context, {
    id: 'p1',
    outcome: 'maybe',
    links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-1'] }],
    conditionRefs: [],
    critical: [],
    technical: [
      {
        name: 'React',
        role: 'responsibility',
        requirement: 'unspecified',
        polarity: 'affirmed',
        ref: 'd-1',
      },
    ],
  });
  const decision = ok(validation);
  expect(decision.technical).toHaveLength(1);
  const observations = [
    {
      id: 'p1',
      present: true,
      structuralValid: true,
      rawOutcome: 'maybe' as const,
      factualEvidence: validation.factualEvidence,
      validation,
    },
  ];
  const digest = hashIngestionJson('synthetic-review-case');
  const identity = {
    ...version,
    campaignId: 'synthetic-review',
    campaignDigest: digest,
    caseId: 'synthetic-react',
    caseDigest: digest,
    basis: basis.identity,
  };
  const group = {
    members: [{ identity, position: 0, localId: 'p1' }],
    requestDigest: digest,
    bodyDigest: digest,
    captureDigest: digest,
  };
  committed(
    await repo.recoverAllowance({
      operationId: 'recover',
      verify: () => Promise.resolve(true),
      allowance: {
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: origin,
        meters: [
          {
            id: 'requests',
            unit: 'requests',
            remaining: 12,
            startsAtMs: origin,
            endsAtMs: origin + 900_000,
          },
          {
            id: 'combined',
            unit: 'combinedTokens',
            remaining: 10_000,
            startsAtMs: origin,
            endsAtMs: origin + 900_000,
          },
        ],
      },
    }),
  );
  async function acquire(
    operationId: string,
    logicalCommandId = 'review-command',
  ) {
    return committed(
      await repo.acquire({
        operationId,
        logicalCommandId,
        ownerToken: operationId,
        commandLimit: {
          requests: 4,
          inputTokens: 2_000,
          completionTokens: 400,
          combinedTokens: 2_400,
        },
      }),
    );
  }
  const lease = await acquire('initial');
  committed(
    await repo.registerWork({
      ...version,
      operationId: 'register',
      lease,
      identity,
    }),
  );
  const reservation = {
    ...version,
    lease,
    group,
    scopeId,
    ledgerGeneration,
    charge,
  };
  const claim = committed(
    await repo.claimAndReserve({ ...reservation, operationId: 'claim' }),
  );
  if (!claim.attemptId) {
    throw new Error('Missing reservation attempt ID');
  }
  const attempt = { ...version, attemptId: claim.attemptId, group };
  const authorization = { ...attempt, lease, scopeId, ledgerGeneration };
  committed(
    await repo.markDispatchAuthorized({
      ...authorization,
      operationId: 'authorize',
    }),
  );
  return {
    repo,
    db,
    lease,
    identity,
    reservation,
    attempt,
    authorization,
    acquire,
    advanceUTC(ms: number) {
      utc += ms;
    },
    advanceBoth(ms: number) {
      utc += ms;
      now += ms;
    },
    settle: (receipt: ScreeningPhysicalReceiptV3, includeObservation = true) =>
      repo.settleAttempt({
        ...attempt,
        lease,
        operationId: 'settle',
        receipt,
        observations: includeObservation ? observations : [],
      }),
  };
}

it.each([
  {
    label: 'rate limiting',
    receipt: {
      ...completed,
      completion: 'unproven',
      envelope: null,
      status: 429,
      retryAfterMs: 1_000,
      disposition: 'unproven_completion',
      metering: unknownUsage,
    },
  },
  {
    label: 'a terminal timeout with evidenced completion',
    receipt: { ...completed, disposition: 'timeout', terminal: 'unproven' },
  },
] satisfies { label: string; receipt: ScreeningPhysicalReceiptV3 }[])(
  'defers $label until a later logical command',
  async ({ receipt }) => {
    const env = await setup();
    committed(await env.settle(receipt, receipt.envelope !== null));
    committed(
      await env.repo.close({ operationId: 'close-initial', lease: env.lease }),
    );
    env.advanceBoth(1_000);
    const resumed = await env.acquire('resumed');
    expect(
      await env.repo.claimAndReserve({
        ...env.reservation,
        lease: resumed,
        operationId: 'retry',
      }),
    ).toMatchObject({ kind: 'refused' });
    committed(
      await env.repo.close({ operationId: 'close-resumed', lease: resumed }),
    );
    env.advanceBoth(60_000);
    const later = await env.acquire('later', 'later-command');
    expect(
      await env.repo.claimAndReserve({
        ...env.reservation,
        lease: later,
        operationId: 'later-retry',
      }),
    ).toMatchObject({ kind: 'confirmed' });
  },
);

it('holds a persisted accepted decision that disagrees with its raw technical evidence', async () => {
  const env = await setup();
  committed(await env.settle(completed));
  expect(
    (await env.repo.readCase(env.identity))?.accepted?.decision.technical,
  ).toHaveLength(1);
  const [document] = (await env.db.collection('screeningWork').get()).docs;
  if (!document) {
    throw new Error('Missing persisted work');
  }
  await document.ref.update('accepted.decision.technical', []);
  expect.soft(await env.repo.readCase(env.identity)).toBeNull();
  expect(await env.repo.readAttempt(env.attempt)).toBeNull();
});

it('holds a persisted debit below the applicable lower bound', async () => {
  const env = await setup();
  const receipt: ScreeningPhysicalReceiptV3 = {
    ...completed,
    metering: {
      kind: 'contradictory',
      exact: {},
      lowerBound: { combinedTokens: 800 },
      unrepresentable: [],
    },
  };
  committed(await env.settle(receipt));
  const attempt = env.db
    .collection('screeningAttempts')
    .doc(env.attempt.attemptId);
  expect(
    (await env.repo.readAttempt(env.attempt))?.metering?.effectiveDebit
      .combinedTokens,
  ).toBe(800);
  await attempt.update('metering.effectiveDebit.combinedTokens', 600);
  expect.soft(await env.repo.readAttempt(env.attempt)).toBeNull();
  expect(await env.repo.readCase(env.identity)).toBeNull();
});

it('applies the UTC publication cutoff while permitting settlement and close', async () => {
  const env = await setup();
  expect(await env.repo.confirmDispatch(env.authorization)).toBe(true);
  env.advanceUTC(env.lease.commandDeadlineMs - 5_000);
  expect.soft(await env.repo.confirmDispatch(env.authorization)).toBe(false);
  expect
    .soft(committed(await env.settle(completed)).outcomes)
    .toEqual(['unresolved']);
  expect((await env.repo.readAttempt(env.attempt))?.receipt).toEqual(completed);
  committed(
    await env.repo.close({ operationId: 'close-protected', lease: env.lease }),
  );
});

it('preserves exact replay for explicit registration operations', async () => {
  const env = await setup();
  const operations = env.db.collection('screeningOperations');
  const before = (await operations.get()).size;
  const input = {
    ...version,
    operationId: 'compatible-registration',
    lease: env.lease,
    identity: env.identity,
  };
  const registered = await env.repo.registerWork(input);
  expect(committed(registered).transition).toBe('registered');
  expect(await env.repo.registerWork(input)).toEqual(registered);
  expect(
    await env.repo.registerWork({
      ...input,
      identity: { ...env.identity, caseId: 'another-case' },
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await operations.get()).size).toBe(before + 1);
});
