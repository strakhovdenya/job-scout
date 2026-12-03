import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { canonicalIngestionJson, loadRuntimeConfig } from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { getAdmission, matchesAllowance } from '../../durable/admission.ts';
import { verifiesEvaluationPermit } from '../../durable/permit.ts';

const utc = Date.UTC(2026, 11, 3);
const datasetId = '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94';
const profile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 7_000,
  maxCompletionTokens: 192,
};
const manifest = {
  datasetId,
  campaignId: 'offline-permit-proof',
  inputDigest:
    '9f1a85f995c29daa7da75318a6b2674e76c89df32e892ff7fa7bd08f8f207380',
  labelManifestDigest:
    'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5',
  profile,
};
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
};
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
  approval: 'synthetic-signature-test',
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

it('rejects a modified command or a signature from a different owner key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const authority = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const other = generateKeyPairSync('ed25519')
    .publicKey.export({
      type: 'spki',
      format: 'pem',
    })
    .toString();
  const payload = { command, capability };
  const message = Buffer.from(
    canonicalIngestionJson(['jobscout-groq-synthetic-permit-v1', payload]),
  );
  const signature = sign(null, message, privateKey).toString('base64url');
  expect(verifiesEvaluationPermit({ ...payload, signature }, authority)).toBe(
    true,
  );
  expect(verifiesEvaluationPermit({ ...payload, signature }, other)).toBe(
    false,
  );
  const changed = {
    ...payload,
    command: { ...command, logicalCommandId: 'changed-command' },
    signature,
  };
  expect(verifiesEvaluationPermit(changed, authority)).toBe(false);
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
