import { createHash } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntimeConfig } from '@job-scout/core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getAdmission, matchesAllowance } from '../../durable/admission.ts';
import { createLocalApprovalVerifier } from '../../durable/cli.ts';

const utc = Date.UTC(2026, 11, 3);
const datasetId = '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94';
const profile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 7_000,
  maxCompletionTokens: 192,
} as const;
const manifest = {
  datasetId,
  campaignId: 'offline-approval-proof',
  inputDigest:
    '9f1a85f995c29daa7da75318a6b2674e76c89df32e892ff7fa7bd08f8f207380',
  labelManifestDigest:
    'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5',
  profile,
} as const;
const command = {
  target: 'evaluation',
  manifest,
  logicalCommandId: 'review-command',
  commandLimit: {
    requests: 1,
    inputTokens: 7_000,
    completionTokens: 192,
    combinedTokens: 7_192,
  },
} as const;
const metering = [
  'requests',
  'inputTokens',
  'completionTokens',
  'combinedTokens',
] as const;
const capability = {
  role: 'evaluation',
  mode: 'live_integration',
  freeOnly: true,
  datasetId,
  campaignId: manifest.campaignId,
  scopeId: 'offline-proof-scope',
  ledgerGeneration: 'proof-generation',
  profile,
  issuedAtMs: utc,
  validFromMs: utc,
  expiresAtMs: utc + 60_000,
  origin: 'https://api.groq.com',
  path: '/openai/v1/chat/completions',
  credentialRef: 'GROQ_API_KEY',
  credentialSha256: createHash('sha256').update('synthetic-key').digest('hex'),
  approval: 'synthetic-local-approval-test',
  freeOnlyEvidence: 'test-only-free-plan',
  exclusiveScopeEvidence: 'test-only-dedicated-scope',
  meteringEvidence: 'test-only-metering',
  clockPolicy: 'verified_utc',
  tokenPolicy: 'prompt_plus_counted_generation',
  meters: metering.map((unit) => ({
    id: unit,
    unit,
    startsAtMs: utc,
    endsAtMs: utc + 60_000,
    safetyMargin: 1,
  })),
} as const;

it('reuses an exact owner approval across commands and refuses a changed or removed approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jobscout-review-approval-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'approval.json');
  const store = {
    processId: '42',
    volumeId: 'a'.repeat(64),
    hubPort: 4401,
    continuity: 'current',
  } as const;
  const execution = { command, store };
  const verify = createLocalApprovalVerifier(execution, file);
  expect(await verify()).toBeNull();

  const { logicalCommandId: _, ...scope } = command;
  const approval = { command: scope, store, capability };
  const writeApproval = (value: unknown) =>
    writeFile(file, JSON.stringify(value), 'utf8');
  await writeApproval(approval);
  expect(await verify()).toEqual(capability);
  const next = {
    ...execution,
    command: { ...command, logicalCommandId: 'next-command' },
  };
  expect(await createLocalApprovalVerifier(next, file)()).toEqual(capability);

  const wrongLimit = {
    ...command,
    commandLimit: { ...command.commandLimit, requests: 2 },
  };
  expect(
    await createLocalApprovalVerifier(
      { ...execution, command: wrongLimit },
      file,
    )(),
  ).toBeNull();
  const wrongStore = { ...store, volumeId: 'b'.repeat(64) };
  expect(
    await createLocalApprovalVerifier(
      { ...execution, store: wrongStore },
      file,
    )(),
  ).toBeNull();
  const wrongCapability = { ...capability, freeOnly: false };
  await writeApproval({ ...approval, capability: wrongCapability });
  expect(await createLocalApprovalVerifier(execution, file)()).toBeNull();

  await writeApproval({
    ...approval,
    capability: { ...capability, approval: 'different-approval' },
  });
  expect(await verify()).toBeNull();
  await unlink(file);
  expect(await verify()).toBeNull();
});

it('requires local live admission and an exact meter policy before credentials can be read', async () => {
  const config = loadRuntimeConfig({
    JOBSCOUT_ENV: 'local',
    JOBSCOUT_PROVIDER_MODE: 'live_integration',
    JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '1',
    JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '7192',
    GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
  });
  const target = {
    role: 'evaluation',
    config,
    datasetId,
    store: {
      processId: 'test',
      volumeId: 'test',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  } as const;
  const loadCredential = vi.fn(() => Promise.resolve('synthetic-key'));
  const readInputs = vi.fn(() =>
    Promise.reject(new Error('Unexpected input read')),
  );
  const effects = {
    now: () => 0,
    utcNow: () => utc,
    signal: new AbortController().signal,
    verifyTarget: () => Promise.resolve(target),
    verifyCapability: () => Promise.resolve(capability),
    readInputs,
    loadCredential,
    wait: () => Promise.resolve(),
  };
  const admitted = await getAdmission(command, effects);
  expect(admitted?.capability.mode).toBe('live_integration');
  if (!admitted) {
    throw new Error('Expected the trusted test capability to validate');
  }
  const allowance = {
    scopeId: capability.scopeId,
    generation: capability.ledgerGeneration,
    nextEligibleAtMs: utc,
    meters: capability.meters.map(({ safetyMargin: _, ...meter }) => ({
      ...meter,
      remaining: 10_000,
    })),
  };
  expect(matchesAllowance(admitted.capability, allowance)).toBe(true);
  expect(
    matchesAllowance(admitted.capability, {
      ...allowance,
      meters: allowance.meters.slice(1),
    }),
  ).toBe(false);
  const splitMeters = capability.meters.filter(
    ({ unit }) => unit !== 'combinedTokens',
  );
  expect(
    await getAdmission(command, {
      ...effects,
      verifyCapability: () =>
        Promise.resolve({ ...capability, meters: splitMeters }),
    }),
  ).toMatchObject({ capability: { mode: 'live_integration' } });
  expect(
    await getAdmission(command, {
      ...effects,
      verifyCapability: () =>
        Promise.resolve({
          ...capability,
          meters: splitMeters.filter(({ unit }) => unit !== 'completionTokens'),
        }),
    }),
  ).toBeNull();
  expect(
    await getAdmission(command, {
      ...effects,
      utcNow: () => capability.expiresAtMs,
    }),
  ).toBeNull();
  expect(
    await getAdmission(command, {
      ...effects,
      verifyTarget: () =>
        Promise.resolve({
          ...target,
          config: { ...config, environment: 'test' },
        }),
    }),
  ).toBeNull();
  expect(
    await getAdmission(command, {
      ...effects,
      verifyCapability: () =>
        Promise.resolve({ ...capability, origin: 'https://example.test' }),
    }),
  ).toBeNull();
  expect(loadCredential).not.toHaveBeenCalled();
  expect(readInputs).not.toHaveBeenCalled();
});
