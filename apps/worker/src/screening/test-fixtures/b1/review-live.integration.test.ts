import { createHash } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agent from '@job-scout/agent';
import { hashIngestionJson, loadRuntimeConfig } from '@job-scout/core';
import { createScreeningRepository } from '@job-scout/firestore';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { runDurableScreeningEvaluation } from '../../durable-evaluation.ts';
import { loadHeldOutScreeningInputs } from '../../evaluate-catalog.ts';
import { commandSchema } from '../../durable/admission.ts';
import { createLocalApprovalVerifier } from '../../durable/cli.ts';
import type { DurableScreeningCapability } from '../../durable/contracts.ts';
import { evaluationEmulator } from './evaluation-emulator.ts';

vi.mock('@job-scout/agent', async (original) => {
  const actual = await original<typeof agent>();
  return { ...actual, runGroqScreeningAttempt: vi.fn() };
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it('uses the durable authorization path for verified live composition without contacting Groq', async () => {
  const { db, target: offlineTarget } = await evaluationEmulator();
  const target = {
    ...offlineTarget,
    config: loadRuntimeConfig({
      JOBSCOUT_ENV: 'local',
      JOBSCOUT_PROVIDER_MODE: 'live_integration',
      JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '1',
      JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '7192',
      GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
    }),
  };
  let utc = Date.now();
  const signal = new AbortController().signal;
  const now = () => performance.now();
  const clock = { now, utcNow: () => utc, signal };
  const catalog = await loadHeldOutScreeningInputs({
    signal,
    monotonicNow: now,
    executionDeadlineMs: now() + 5_000,
  });
  const profile = {
    model: 'openai/gpt-oss-20b',
    maxInputTokens: 7_000,
    maxCompletionTokens: 192,
  } as const;
  const manifest = {
    datasetId: target.datasetId,
    campaignId: 'live-branch-offline-proof',
    inputDigest: hashIngestionJson(catalog.inputs),
    labelManifestDigest:
      'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5',
    profile,
  };
  const store = createScreeningRepository(target, clock);
  onTestFinished(() => store.dispose());
  const units = ['requests', 'combinedTokens'] as const;
  const meters = units.map((unit) => ({
    id: 'verified-' + unit,
    unit,
    startsAtMs: utc,
    endsAtMs: utc + 60_000,
    remaining: 20_000,
  }));
  const allowance = {
    scopeId: 'offline-verified-scope',
    generation: 'offline-verified-generation',
    nextEligibleAtMs: utc,
    meters,
  };
  expect(
    await store.recoverAllowance({
      operationId: 'enroll-test-meters',
      allowance,
      verify: () => Promise.resolve(true),
    }),
  ).toMatchObject({ kind: 'confirmed' });
  const credential = 'synthetic-key-for-substituted-adapter';
  const capability: DurableScreeningCapability = {
    role: 'evaluation',
    mode: 'live_integration',
    freeOnly: true,
    datasetId: target.datasetId,
    campaignId: manifest.campaignId,
    scopeId: allowance.scopeId,
    ledgerGeneration: allowance.generation,
    validFromMs: utc,
    expiresAtMs: utc + 60_000,
    issuedAtMs: utc,
    origin: 'https://api.groq.com',
    path: '/openai/v1/chat/completions',
    profile,
    credentialRef: 'GROQ_API_KEY',
    credentialSha256: createHash('sha256').update(credential).digest('hex'),
    approval: 'test-approval',
    freeOnlyEvidence: 'test-free-scope',
    exclusiveScopeEvidence: 'test-exclusive-scope',
    meteringEvidence: 'test-metering',
    clockPolicy: 'verified_utc',
    tokenPolicy: 'prompt_plus_counted_generation',
    meters: meters.map(({ remaining: _, ...meter }) => ({
      ...meter,
      safetyMargin: 1,
    })),
  };
  const simulatedStart = vi.fn();
  const adapter = vi.mocked(agent.runGroqScreeningAttempt);
  adapter.mockImplementation(async (prepared, controls) => {
    expect(controls.offlineTransport).toBeUndefined();
    expect(controls.credential).toBe(credential);
    expect(prepared.request.bodyBytes).toBeGreaterThan(profile.maxInputTokens);
    const dispatch = { started: false };
    await controls.authorizeAndStart((permit) => {
      expect(permit.isCurrent()).toBe(true);
      dispatch.started = true;
      simulatedStart();
      return true;
    });
    if (!dispatch.started) {
      return {
        kind: 'unresolved',
        reason: 'cancelled',
        delivery: 'unsent',
        usage: null,
        rawOutcome: null,
        cleanup: 'closed',
      };
    }
    const observed = await db
      .collection('screeningAttempts')
      .where('entry.state', '==', 'authorized')
      .get();
    expect(observed.size).toBe(1);
    return {
      kind: 'refused',
      delivery: 'responded',
      usage: null,
      partialUsage: { requests: 1, inputTokens: 7_001 },
      rawOutcome: null,
      cleanup: 'closed',
      observedStart: true,
    };
  });
  const command = {
    target: 'evaluation' as const,
    manifest,
    logicalCommandId: 'first-command',
    commandLimit: {
      requests: 1,
      inputTokens: 7_000,
      completionTokens: 192,
      combinedTokens: 7_192,
    },
  };
  const approvalStore = {
    processId: target.store.processId,
    volumeId: target.store.volumeId,
    hubPort: Number(new URL(target.store.hubUrl).port),
    continuity: target.store.continuity,
  };
  const directory = await mkdtemp(join(tmpdir(), 'jobscout-live-approval-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const approvalFile = join(directory, 'approval.json');
  const { logicalCommandId: _, ...approvedCommand } = command;
  const approval = JSON.stringify({
    command: approvedCommand,
    store: approvalStore,
    capability,
  });
  const verifyCapability = createLocalApprovalVerifier(
    { command: commandSchema.parse(command), store: approvalStore },
    approvalFile,
  );
  const effects = {
    ...clock,
    verifyTarget: () => Promise.resolve(target),
    verifyCapability,
    readInputs: () => Promise.resolve(catalog),
    loadCredential: vi.fn(() => Promise.resolve(credential)),
    wait: () => Promise.resolve(),
  };
  expect(await runDurableScreeningEvaluation(command, effects)).toEqual({
    kind: 'refused',
    reason: 'capability_refused',
  });
  expect(effects.loadCredential).not.toHaveBeenCalled();
  await writeFile(approvalFile, approval, 'utf8');
  const before = await runDurableScreeningEvaluation(command, {
    ...effects,
    loadCredential: () => Promise.resolve('different-synthetic-key'),
  });
  expect(before).toEqual({ kind: 'refused', reason: 'credential_refused' });
  expect(adapter).not.toHaveBeenCalled();
  const withoutApproval = await runDurableScreeningEvaluation(
    { ...command, logicalCommandId: 'revoked-command' },
    {
      ...effects,
      async verifyCapability() {
        const authorized = await db
          .collection('screeningAttempts')
          .where('entry.state', '==', 'authorized')
          .get();
        if (!authorized.empty) {
          await unlink(approvalFile);
        }
        return verifyCapability();
      },
    },
  );
  expect(withoutApproval).toMatchObject({
    kind: 'completed',
    trace: { metrics: { observedStarts: 0, possibleStarts: 0 } },
  });
  expect(simulatedStart).not.toHaveBeenCalled();
  await writeFile(approvalFile, approval, 'utf8');
  utc += 1_100;
  const result = await runDurableScreeningEvaluation(
    { ...command, logicalCommandId: 'verified-command' },
    effects,
  );
  expect(result).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: {
        observedStarts: 1,
        known: { requests: 1, inputTokens: 7_001 },
        conservative: { completionTokens: 192, combinedTokens: 7_192 },
      },
    },
  });
  expect(simulatedStart).toHaveBeenCalledOnce();
  const closed = await db
    .collection('screeningQuota')
    .where('closed', '==', true)
    .get();
  expect(closed.size).toBe(1);
  utc += 1_100;
  const deferred = await runDurableScreeningEvaluation(
    { ...command, logicalCommandId: 'after-over-bound' },
    effects,
  );
  expect(deferred).toMatchObject({
    kind: 'completed',
    trace: { metrics: { outcomes: { deferred: 1 } } },
  });
  const deferredRows = await db
    .collection('screeningWork')
    .where('quotaDeferred', '==', true)
    .get();
  expect(deferredRows.size).toBe(1);
  expect(deferredRows.docs[0]?.get('attempts')).toEqual([]);
  expect(adapter).toHaveBeenCalledTimes(2);
}, 90_000);
