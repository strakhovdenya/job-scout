import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  rankingDecisionsEndpoint,
  rankingDecisionsModel,
} from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { syntheticKey } from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { foregroundFixture } from './fixtures.ts';
import { admitOwnerActivation } from './owner-activation.ts';
import { runForeground, type ForegroundInput } from './session.ts';

it('refuses unsafe admission and runs collection-only without AI', async () => {
  const { input, effects } = await foregroundFixture();
  const badProfile = join(dirname(input.profilePath), 'invalid.json');
  const oversizedProfile = join(dirname(input.profilePath), 'oversized.json');
  const profileDirectory = join(dirname(input.profilePath), 'directory');
  await writeFile(badProfile, '{}');
  await writeFile(
    oversizedProfile,
    Buffer.concat([
      await readFile(input.profilePath),
      Buffer.alloc(1024 * 1024, 0x20),
    ]),
  );
  await mkdir(profileDirectory);
  const unsafe: ForegroundInput[] = [
    { ...input, mode: 'production' },
    { ...input, target: { ...input.target, firestore: { mode: 'cloud' } } },
    { ...input, profilePath: badProfile },
    { ...input, profilePath: oversizedProfile },
    { ...input, profilePath: profileDirectory },
    { ...input, privateRoot: process.cwd() },
    { ...input, limits: { ...input.limits, reportBytes: 1 } },
    { ...input, limits: { ...input.limits, finalizationMs: 0 } },
  ];
  for (const candidate of unsafe) {
    await expect(runForeground(candidate, effects)).resolves.toMatchObject({
      outcome: 'refused',
    });
  }
  expect(effects.lookupSource).not.toHaveBeenCalled();
  expect(effects.dispatchSource).not.toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
});

it('continues within cumulative budgets and protects close and finalization', async () => {
  const { input, effects } = await foregroundFixture();
  const noWorkWindow = {
    ...input,
    limits: { ...input.limits, elapsedMs: 35_000, finalizationMs: 35_000 },
  };
  await expect(runForeground(noWorkWindow, effects)).resolves.toMatchObject({
    outcome: 'refused',
  });
  expect(effects.wait).not.toHaveBeenCalled();
  expect(effects.dispatchSource).not.toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
});

const diagnosticReasonSchema = z.enum([
  'ledger_mismatch',
  'storage_budget_exhausted',
  'command_deadline_exceeded',
  'quota_cooldown',
  'unsafe_input',
  'report_capacity_exceeded',
  'cleanup_unverified',
  'invalid_config',
]);

const diagnosticsSchema = z.object({
  reasonCode: diagnosticReasonSchema,
  ledgerRemaining: z.int().nonnegative().optional(),
  quotaRemaining: z.int().nonnegative().optional(),
  storageUsed: z.int().nonnegative().optional(),
  storageLimit: z.int().nonnegative().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  deadlineMs: z.number().nonnegative().optional(),
});

function readDiagnostics(result: unknown) {
  if (typeof result !== 'object' || result === null) {
    return null;
  }
  const value: unknown = Reflect.get(result, 'diagnostics');
  const parsed = diagnosticsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

it('reports allowlisted diagnostic reason codes and counters on non-complete outcomes', async () => {
  const { input, effects, advance } = await foregroundFixture();

  const unsafeResult = await runForeground(
    { ...input, mode: 'production' },
    effects,
  );
  expect.soft(unsafeResult.outcome).toBe('refused');
  expect.soft(readDiagnostics(unsafeResult)).toMatchObject({
    reasonCode: 'unsafe_input',
  });

  const expiredWindow: ForegroundInput = {
    ...input,
    limits: { ...input.limits, elapsedMs: 35_000, finalizationMs: 35_000 },
  };
  const deadlineResult = await runForeground(expiredWindow, effects);
  expect.soft(deadlineResult.outcome).toBe('refused');
  const deadlineDiagnostics = readDiagnostics(deadlineResult);
  expect
    .soft(deadlineDiagnostics?.reasonCode)
    .toBe('command_deadline_exceeded');
  expect.soft(typeof deadlineDiagnostics?.elapsedMs).toBe('number');
  expect.soft(typeof deadlineDiagnostics?.deadlineMs).toBe('number');

  // Verify the source contract defines the allowlisted codes required by TR-3.
  const contractsText = await readFile(
    new URL('./contracts.ts', import.meta.url),
    'utf8',
  );
  const requiredReasonCodes = [
    'ledger_mismatch',
    'storage_budget_exhausted',
    'command_deadline_exceeded',
    'quota_cooldown',
    'unsafe_input',
  ] as const;
  for (const code of requiredReasonCodes) {
    expect
      .soft(contractsText, `contracts.ts must declare reasonCode '${code}'`)
      .toContain(code);
  }

  // Ensure CLI emits structured reasonCode JSON on stdout and summary on stderr
  // without leaking secrets, profile paths, or vacancy text.
  const run = promisify(execFile);
  let cliStdout = '';
  let cliStderr = '';
  try {
    const output = await run(
      process.execPath,
      [
        '--conditions=@job-scout/source',
        'apps/worker/src/manual-foreground/cli.ts',
        '--profile',
        input.profilePath,
        '--report-root',
        input.privateRoot,
      ],
      {
        env: {
          ...(process.env.SystemRoot
            ? { SystemRoot: process.env.SystemRoot }
            : {}),
          JOBSCOUT_ENV: 'production',
          JOBSCOUT_PROVIDER_MODE: 'offline',
          GEMINI_API_KEY: syntheticKey,
        },
        timeout: 15_000,
      },
    );
    cliStdout = output.stdout;
    cliStderr = output.stderr;
  } catch (error) {
    if (error && typeof error === 'object') {
      const stdout: unknown = Reflect.get(error, 'stdout');
      const stderr: unknown = Reflect.get(error, 'stderr');
      cliStdout = typeof stdout === 'string' ? stdout : '';
      cliStderr = typeof stderr === 'string' ? stderr : '';
    }
  }
  const combined = cliStdout + cliStderr;
  const parsedStdout: unknown = cliStdout ? JSON.parse(cliStdout) : null;
  const cliDiagnostics = readDiagnostics(parsedStdout);
  expect.soft(cliDiagnostics).not.toBeNull();
  if (cliDiagnostics) {
    expect.soft(cliStderr).toContain(cliDiagnostics.reasonCode);
  }
  expect.soft(combined).not.toContain(syntheticKey);
  expect.soft(combined).not.toContain(input.profilePath);
  expect.soft(combined).not.toContain('Synthetic vacancy');

  // Keep clock fixture referenced for deterministic runs.
  advance(0);
}, 20_000);

it('supports opt-in local sessionId auto-rotation while preserving strict default binding', async () => {
  const { input, effects } = await foregroundFixture();
  const staticSessionId = '11111111-1111-4111-8111-111111111111';
  const rotatedSessionId = '22222222-2222-4222-8222-222222222222';
  const volumeId = 'synthetic-volume-id';
  const storageRoot = '/home/node/emulator/data';
  const hubUrl = 'http://127.0.0.1:4403';
  const now = effects.utcNow();
  const sharedBounds = {
    purpose: 'owner_first_test',
    datasetId: input.datasetId,
    projectId: 'demo-job-scout-first-test',
    profilePath: input.profilePath,
    privateRoot: input.privateRoot,
    volumeId,
    hubUrl,
    storageRoot,
    startsAtMs: now - 60_000,
    expiresAtMs: now + 60_000,
  };
  const ownerApproval = {
    ...sharedBounds,
    providerProjectId: 'synthetic-provider-project',
    model: rankingDecisionsModel,
    endpoint: rankingDecisionsEndpoint,
    credentialReference: 'env:JOBSCOUT_FIRST_TEST_API_KEY',
    credentialDigest: 'a'.repeat(64),
    sessionId: staticSessionId,
  };
  const sourcePermission = {
    ...sharedBounds,
    source: 'jobicy',
    revision: input.settings.policy?.revision ?? 'synthetic-foreground',
    operations: ['collect', 'status', 'store', 'display'],
  };
  const evidence: Record<string, unknown> = {
    'owner-approval.json': ownerApproval,
    'source-permission.json': sourcePermission,
  };
  const activation = {
    ownerApproval: 'owner-approval.json',
    sourcePermission: 'source-permission.json',
    providerTerms: 'provider-terms.json',
    dataHandling: 'data-handling.json',
    quotaContinuity: 'quota-continuity.json',
    credentialReference: 'env:JOBSCOUT_FIRST_TEST_API_KEY',
  };
  const ownerEffects = {
    ...effects,
    readEvidence: (ref: string) => Promise.resolve(evidence[ref]),
    inspectStore: () =>
      Promise.resolve({
        processId: 'synthetic-started-at',
        volumeId,
        hubUrl,
        storageRoot,
      }),
  };
  const baseInput: ForegroundInput = {
    ...input,
    mode: 'owner_first_test',
    collectionOnly: true,
    store: { hubUrl, storageRoot },
    activation,
  };

  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      new Response(JSON.stringify({ firestore: { port: 8080 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
  try {
    // Matching static sessionId succeeds under strict default binding.
    const matching = await admitOwnerActivation(
      { ...baseInput, sessionId: staticSessionId },
      ownerEffects,
      effects.now() + 10_000,
    );
    expect(matching).not.toBeNull();

    // Mismatched sessionId without opt-in flag fails closed.
    const mismatched = await admitOwnerActivation(
      { ...baseInput, sessionId: rotatedSessionId },
      ownerEffects,
      effects.now() + 10_000,
    );
    expect(mismatched).toBeNull();

    // Opt-in local auto-rotation allows a freshly generated sessionId UUID.
    const autoRotated = await admitOwnerActivation(
      Object.assign({}, baseInput, {
        sessionId: rotatedSessionId,
        autoSessionId: true,
      }),
      ownerEffects,
      effects.now() + 10_000,
    );
    expect(autoRotated).not.toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }

  // CLI must declare and support --auto-session-id rather than rejecting it as unknown.
  const run = promisify(execFile);
  let cliStderr = '';
  try {
    const output = await run(
      process.execPath,
      [
        '--conditions=@job-scout/source',
        'apps/worker/src/manual-foreground/cli.ts',
        '--auto-session-id',
        '--profile',
        input.profilePath,
        '--report-root',
        input.privateRoot,
      ],
      {
        env: {
          ...(process.env.SystemRoot
            ? { SystemRoot: process.env.SystemRoot }
            : {}),
          JOBSCOUT_ENV: 'production',
          JOBSCOUT_PROVIDER_MODE: 'offline',
        },
        timeout: 15_000,
      },
    );
    cliStderr = output.stderr;
  } catch (error) {
    if (error && typeof error === 'object') {
      const stderr: unknown = Reflect.get(error, 'stderr');
      cliStderr = typeof stderr === 'string' ? stderr : '';
    }
  }
  expect(cliStderr).not.toContain('ERR_PARSE_ARGS_UNKNOWN_OPTION');
  expect(cliStderr).not.toContain("Unknown option '--auto-session-id'");
}, 20_000);
