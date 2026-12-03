import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const historicalCli = fileURLToPath(
  new URL('./evaluate-cli.ts', import.meta.url),
);
const durableCli = fileURLToPath(
  new URL('./durable-evaluation-cli.ts', import.meta.url),
);
const accessMarker = 'SYNTHETIC_GROQ_CREDENTIAL_READ';
const networkMarker = 'SYNTHETIC_UNEXPECTED_NETWORK';
const credential = 'SYNTHETIC_CREDENTIAL_MUST_NOT_LEAK';

function launch(
  entry: string,
  argv: readonly string[],
  config: NodeJS.ProcessEnv,
  preload?: string,
) {
  const effects = preload ? ['--import', pathToFileURL(preload).href] : [];
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    METADATA_SERVER_DETECTION: 'none',
    ...config,
  };
  return spawnSync(
    process.execPath,
    ['--conditions=@job-scout/source', ...effects, entry, ...argv],
    { cwd: repo, env, encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );
}

function privateInputs() {
  const folder = mkdtempSync(join(tmpdir(), 'jobscout-b1-cli-'));
  onTestFinished(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const manifest = join(folder, 'synthetic-evaluation-manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
      campaignId: 'held-out-groq-campaign',
      labelManifestDigest: 'b'.repeat(64),
      inputDigest: 'a'.repeat(64),
      profile: {
        model: 'openai/gpt-oss-20b',
        maxInputTokens: 12_288,
        maxCompletionTokens: 192,
      },
    }),
  );

  const preload = join(folder, 'observe-effects.cjs');
  writeFileSync(
    preload,
    [
      'const { syncBuiltinESMExports } = require("node:module");',
      'process.env = new Proxy(process.env, { get(target, key, receiver) {',
      '  if (key === "GROQ_API_KEY") {',
      '    process.stderr.write("' + accessMarker + '\\n");',
      '    throw new Error("' + accessMarker + '");',
      '  }',
      '  return Reflect.get(target, key, receiver);',
      '} });',
      'const sent = () => {',
      '  process.stderr.write("' + networkMarker + '\\n");',
      '  throw new Error("' + networkMarker + '");',
      '};',
      'globalThis.fetch = sent;',
      'for (const name of ["node:http", "node:https"]) {',
      '  require(name).request = sent;',
      '  require(name).get = sent;',
      '}',
      'require("node:net").Socket.prototype.connect = sent;',
      'syncBuiltinESMExports();',
    ].join('\n'),
  );
  return { manifest, preload };
}

it('isolates synthetic evaluation and preserves the scripted command', () => {
  const { manifest, preload } = privateInputs();
  const environment = {
    JOBSCOUT_ENV: 'test',
    JOBSCOUT_PROVIDER_MODE: 'offline',
    GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    GROQ_API_KEY: credential,
  };
  const old = launch(
    historicalCli,
    ['--cohort', 'scope'],
    environment,
    preload,
  );
  expect(old.error).toBeUndefined();
  expect(old.status, old.stdout + old.stderr).toBe(0);
  expect(old.stderr).toBe('');
  expect(
    z
      .looseObject({
        complete: z.literal(true),
        mode: z.literal('offline_scripted'),
        model: z.literal('jobscout-scripted-v1'),
        counts: z.looseObject({
          scriptStarts: z.literal(7),
          acceptedDecisions: z.literal(7),
        }),
      })
      .safeParse(JSON.parse(old.stdout)).success,
  ).toBe(true);

  for (const [mode, projectId, emulator, role, flags] of [
    ['offline', 'demo-job-scout-test', '127.0.0.1:8080', 'evaluation', []],
    ['offline', 'demo-job-scout-eval', '127.0.0.1:8082', 'fixtures', []],
    [
      'offline',
      'demo-job-scout-eval',
      '127.0.0.1:8082',
      'evaluation',
      ['--reset'],
    ],
    [
      'live_integration',
      'demo-job-scout-eval',
      '127.0.0.1:8082',
      'evaluation',
      [],
    ],
  ] as const) {
    const run = launch(
      durableCli,
      ['--target', role, '--manifest', manifest, ...flags],
      {
        ...environment,
        JOBSCOUT_PROVIDER_MODE: mode,
        GOOGLE_CLOUD_PROJECT: projectId,
        FIRESTORE_EMULATOR_HOST: emulator,
      },
      preload,
    );
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status).not.toBe(0);
    const diagnostic = run.stdout + run.stderr;
    expect(diagnostic.trim()).not.toBe('');
    expect(Buffer.byteLength(diagnostic)).toBeLessThan(2_048);
    for (const forbidden of [
      accessMarker,
      networkMarker,
      credential,
      manifest,
    ]) {
      expect(diagnostic).not.toContain(forbidden);
    }
    expect(diagnostic).not.toMatch(/^\s*at /m);
  }
}, 30_000);
