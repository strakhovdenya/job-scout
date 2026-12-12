import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadRuntimeConfig,
  screeningAllowanceSchema,
  type ScreeningAllowance,
  type ScreeningMeterWindow,
} from '@job-scout/core';
import type {
  ScreeningGroupV3,
  ScreeningWorkIdentityV3,
  ScreeningWorkRowV3,
} from '@job-scout/firestore';
import type * as FirestoreModule from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { durableCampaignDigestV3, pinnedCohorts } from './durable/admission.ts';
import { createLocalApprovalVerifier } from './durable/cli.ts';
import type {
  DurableScreeningCapability,
  DurableScreeningCommand,
  DurableScreeningCommandV3,
  DurableScreeningEffects,
} from './durable/contracts.ts';
import { executeDurableScreening } from './durable/execute.ts';
import { loadDurableScreeningInputs } from './evaluate-catalog.ts';

const { repositoryFactory } = vi.hoisted(() => ({
  repositoryFactory: vi.fn(),
}));
vi.mock('@job-scout/firestore', async (original) => ({
  ...(await original<typeof FirestoreModule>()),
  createScreeningRepository: repositoryFactory,
}));

const utc = Date.UTC(2026, 11, 12, 12);
const deadline = utc + 60_000;
const scopeId = 'synthetic-b2-quota-admission';
const ledgerGeneration = 'synthetic-b2-quota-ledger';
const version = { schemaVersion: 3 } as const;
const profile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 4_000,
  maxCompletionTokens: 1_200,
} as const;
const reservation = {
  requests: 1,
  inputTokens: 4_000,
  completionTokens: 1_200,
  combinedTokens: 5_200,
};
const datasetId = '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94';
const campaignId = 'synthetic-b2-quota';
const command = {
  target: 'evaluation' as const,
  logicalCommandId: 'synthetic-b2-quota-command',
  commandLimit: reservation,
  manifest: {
    ...version,
    datasetId,
    campaignId,
    profile,
    cohort: 'tuning',
    groupSize: 1,
    inputDigest: pinnedCohorts.tuning.inputs,
    labelManifestDigest: pinnedCohorts.tuning.labels,
  },
} satisfies DurableScreeningCommandV3;
const providerMeters = (
  [
    { id: 'requests', unit: 'requests', remaining: 4 },
    { id: 'daily-tokens', unit: 'combinedTokens', remaining: 20_000 },
  ] as const
).map((meter) => ({
  ...meter,
  startsAtMs: utc,
  endsAtMs: deadline,
})) satisfies ScreeningAllowance['meters'];
const localMeter = {
  id: 'local-tokens',
  unit: 'combinedTokens',
  startsAtMs: utc,
  endsAtMs: deadline,
  localAuthorizationId: 'b2-grant-001',
  localAuthorizationCeiling: 10_400,
  remaining: 5_200,
} as const;
type TestAllowance = Omit<ScreeningAllowance, 'meters'> & {
  readonly meters: readonly (ScreeningMeterWindow & {
    readonly localAuthorizationId?: string;
    readonly localAuthorizationCeiling?: number;
  })[];
};
const providerAllowance = {
  scopeId,
  generation: ledgerGeneration,
  nextEligibleAtMs: utc,
  meters: providerMeters,
} satisfies ScreeningAllowance;
const localAllowance = {
  ...providerAllowance,
  meters: [...providerMeters, localMeter],
};
const store = {
  processId: '42',
  volumeId: 'a'.repeat(64),
  hubPort: 4401,
  continuity: 'current',
} as const;
const env = {
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
};
const live = {
  role: 'evaluation',
  mode: 'live_integration',
  freeOnly: true,
  datasetId,
  campaignId,
  profile,
  scopeId,
  ledgerGeneration,
  issuedAtMs: utc,
  validFromMs: utc,
  expiresAtMs: deadline,
  origin: 'https://api.groq.com',
  path: '/openai/v1/chat/completions',
  credentialRef: 'GROQ_API_KEY',
  credentialSha256: 'a'.repeat(64),
  approval: 'synthetic-owner-approval',
  freeOnlyEvidence: 'synthetic-free-evidence',
  exclusiveScopeEvidence: 'synthetic-scope-evidence',
  meteringEvidence: 'synthetic-meter-evidence',
  clockPolicy: 'verified_utc',
  tokenPolicy: 'prompt_plus_counted_generation',
  meters: policy(providerAllowance),
} as const satisfies DurableScreeningCapability;
const liveV3 = {
  ...live,
  ...version,
  campaignDigest: durableCampaignDigestV3(command.manifest),
};
const estimated = 'estimated_prompt_plus_counted_generation';

function policy(allowance: TestAllowance) {
  return allowance.meters.map(({ remaining: _, ...meter }) => ({
    ...meter,
    safetyMargin: 0,
  }));
}

function controlledEffects(
  capability: DurableScreeningCapability,
  allowance: TestAllowance,
) {
  const offline = capability.mode === 'controlled_offline';
  const config = loadRuntimeConfig({
    ...env,
    JOBSCOUT_ENV: offline ? 'test' : 'local',
    JOBSCOUT_PROVIDER_MODE: offline ? 'offline' : 'live_integration',
    JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '1',
    JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '5200',
  });
  const signal = new AbortController().signal;
  const now = () => 0;
  const rows = new Map<string, ScreeningWorkRowV3>();
  const claimAndReserve = vi.fn(
    (_claim: {
      group: ScreeningGroupV3;
      charge: typeof reservation;
      meterPolicy?: ReturnType<typeof policy>;
    }) =>
      Promise.resolve({ kind: 'refused', reason: 'quota_exhausted' } as const),
  );
  const acquire = vi.fn(() =>
    Promise.resolve({
      kind: 'confirmed',
      value: {
        token: 'test-owner',
        generation: 1,
        logicalCommandId: command.logicalCommandId,
        expiresAtMs: 480_000,
        commandDeadlineMs: 420_000,
      },
    }),
  );
  const loadCredential = vi.fn(() =>
    Promise.reject(new Error('Unexpected credential read')),
  );
  const readInputs = vi.fn(() =>
    loadDurableScreeningInputs('tuning', {
      signal,
      monotonicNow: now,
      executionDeadlineMs: 1_000,
    }),
  );
  repositoryFactory.mockReturnValue({
    readAllowance: () => Promise.resolve(allowance),
    acquire,
    claimAndReserve,
    readCase: ({ caseId }: { caseId: string }) =>
      Promise.resolve(rows.get(caseId) ?? null),
    registerWork: ({ identity }: { identity: ScreeningWorkIdentityV3 }) => {
      rows.set(identity.caseId, {
        identity,
        participations: [],
        accepted: null,
        nextEligibleAtMs: null,
        commandEligibleAtMs: utc,
      });
      return Promise.resolve({ kind: 'confirmed' });
    },
    close: () => Promise.resolve({ kind: 'confirmed' }),
    dispose: () => Promise.resolve(),
  });
  const effects: DurableScreeningEffects = {
    now,
    utcNow: () => utc,
    signal,
    verifyTarget: () =>
      Promise.resolve({
        config,
        datasetId,
        role: 'evaluation',
        store: { ...store, hubUrl: 'http://127.0.0.1:4401' },
      }),
    verifyCapability: () => Promise.resolve(capability),
    readInputs,
    loadCredential,
    wait: () => Promise.resolve(),
    ...(offline
      ? {
          offlineTransport: {
            port: 4443,
            ca: '',
            resolve: () => Promise.reject(new Error('Unexpected transport')),
            observeStart: () => {
              throw new Error('Unexpected physical start');
            },
          },
        }
      : {}),
  };
  return { effects, acquire, claimAndReserve, readInputs, loadCredential };
}

it('binds the estimated reservation and finite local meter to the live permit', async () => {
  for (const [scenario, tokenPolicy, allowance] of [
    ['provider allowance with estimate', estimated, providerAllowance],
    ['local authorization with estimate', estimated, localAllowance],
    [
      'local authorization with verified input bound',
      live.tokenPolicy,
      localAllowance,
    ],
  ] as const) {
    const meterPolicy = policy(allowance);
    const controlled = controlledEffects(
      { ...liveV3, tokenPolicy, meters: meterPolicy },
      allowance,
    );
    const result = await executeDurableScreening(command, controlled.effects);
    expect.soft(result, scenario).toMatchObject({ kind: 'completed' });
    expect
      .soft(controlled.claimAndReserve, scenario)
      .toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          scopeId,
          ledgerGeneration,
          charge: reservation,
          meterPolicy,
        }),
      );
    expect(controlled.loadCredential, scenario).not.toHaveBeenCalled();
  }
});

it('refuses mismatched authority and missing free-only evidence before ownership or credentials', async () => {
  const {
    localAuthorizationId: _id,
    localAuthorizationCeiling: _ceiling,
    ...withoutLocalBasis
  } = localMeter;
  const permit = { ...liveV3, meters: policy(localAllowance) };
  for (const [scenario, capability, allowance] of [
    [
      'provider instead of local basis',
      permit,
      { ...localAllowance, meters: [...providerMeters, withoutLocalBasis] },
    ],
    [
      'different owner grant',
      permit,
      {
        ...localAllowance,
        meters: [
          ...providerMeters,
          { ...localMeter, localAuthorizationId: 'b2-grant-002' },
        ],
      },
    ],
    [
      'different immutable ceiling',
      permit,
      {
        ...localAllowance,
        meters: [
          ...providerMeters,
          { ...localMeter, localAuthorizationCeiling: 10_401 },
        ],
      },
    ],
    [
      'balance above the ceiling',
      permit,
      {
        ...localAllowance,
        meters: [...providerMeters, { ...localMeter, remaining: 10_401 }],
      },
    ],
    [
      'missing free-only evidence',
      { ...permit, freeOnlyEvidence: '' },
      localAllowance,
    ],
    [
      'free-only enforcement absent',
      { ...permit, freeOnly: false },
      localAllowance,
    ],
  ] as const) {
    const controlled = controlledEffects(capability, allowance);
    await expect(
      executeDurableScreening(command, controlled.effects),
      scenario,
    ).resolves.toMatchObject({ kind: 'refused' });
    expect(controlled.acquire, scenario).not.toHaveBeenCalled();
    expect(controlled.claimAndReserve, scenario).not.toHaveBeenCalled();
    expect(controlled.loadCredential, scenario).not.toHaveBeenCalled();
  }
});

it('refuses local allowance for historical and controlled-offline Worker commands', async () => {
  const historical: DurableScreeningCommand = {
    ...command,
    manifest: {
      datasetId,
      campaignId,
      profile,
      inputDigest: pinnedCohorts['held-out'].inputs,
      labelManifestDigest: pinnedCohorts['held-out'].labels,
    },
  };
  const offline = {
    role: 'evaluation',
    mode: 'controlled_offline',
    freeOnly: true,
    datasetId,
    campaignId,
    scopeId,
    ledgerGeneration,
    profile,
    validFromMs: utc,
    expiresAtMs: deadline,
  } as const;
  const historicalLive = { ...live, meters: policy(localAllowance) };
  const existingHistoricalMeterShape = {
    ...live,
    meters: policy({
      ...providerAllowance,
      meters: [
        ...providerMeters,
        {
          id: localMeter.id,
          unit: localMeter.unit,
          startsAtMs: utc,
          endsAtMs: deadline,
          remaining: 0,
        },
      ],
    }),
  };
  for (const [scenario, request, capability] of [
    [
      'historical live with local rows in its capability',
      historical,
      historicalLive,
    ],
    [
      'historical live with local rows in storage only',
      historical,
      existingHistoricalMeterShape,
    ],
    ['historical controlled-offline', historical, offline],
    [
      'v3 controlled-offline',
      command,
      { ...offline, ...version, campaignDigest: liveV3.campaignDigest },
    ],
  ] as const) {
    const controlled = controlledEffects(capability, localAllowance);
    await expect(
      executeDurableScreening(request, controlled.effects),
      scenario,
    ).resolves.toMatchObject({ kind: 'refused' });
    expect.soft(controlled.acquire, scenario).not.toHaveBeenCalled();
    expect.soft(controlled.readInputs, scenario).not.toHaveBeenCalled();
    expect(controlled.claimAndReserve, scenario).not.toHaveBeenCalled();
    expect(controlled.loadCredential, scenario).not.toHaveBeenCalled();
  }
});

it('preserves provider meter encoding and validates the paired local grant fields', () => {
  expect(screeningAllowanceSchema.parse(providerAllowance)).toStrictEqual(
    providerAllowance,
  );
  expect
    .soft(screeningAllowanceSchema.safeParse(localAllowance).success)
    .toBe(true);
  const { localAuthorizationId: _id, ...ceilingOnly } = localMeter;
  const { localAuthorizationCeiling: _ceiling, ...idOnly } = localMeter;
  for (const meter of [
    ceilingOnly,
    idOnly,
    { ...localMeter, localAuthorizationId: '' },
    { ...localMeter, localAuthorizationCeiling: 0 },
    { ...localMeter, localAuthorizationCeiling: Number.MAX_SAFE_INTEGER + 1 },
    { ...localMeter, remaining: localMeter.localAuthorizationCeiling + 1 },
  ]) {
    expect(
      screeningAllowanceSchema.safeParse({
        ...providerAllowance,
        meters: [...providerMeters, meter],
      }).success,
    ).toBe(false);
  }
  const otherGrant = {
    ...localMeter,
    id: 'other-local-meter',
    localAuthorizationId: 'b2-grant-002',
  };
  expect(
    screeningAllowanceSchema.safeParse({
      ...localAllowance,
      meters: [...localAllowance.meters, otherGrant],
    }).success,
  ).toBe(false);
});

it('reads an exact prospective approval and invalidates it when the input policy changes', async () => {
  const directory = await mkdtemp(
    join(tmpdir(), 'jobscout-b2-grant-approval-'),
  );
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'approval.json');
  const { logicalCommandId: _, ...scope } = command;
  const capability = {
    ...liveV3,
    tokenPolicy: estimated,
    meters: policy(localAllowance),
  };
  const approval = { command: scope, store, capability };
  await writeFile(file, JSON.stringify(approval));
  const verify = createLocalApprovalVerifier({ command, store }, file);
  expect.soft(await verify()).toEqual(capability);
  await writeFile(
    file,
    JSON.stringify({
      ...approval,
      capability: { ...capability, tokenPolicy: live.tokenPolicy },
    }),
  );
  expect(await verify()).toBeNull();
});
