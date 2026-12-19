import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as agent from '@job-scout/agent';
import * as core from '@job-scout/core';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  invoke,
  rank as historicalRank,
  rankingFixture,
  reply as historicalReply,
} from './test-fixtures/ranking/evaluation.ts';
import {
  authority,
  campaign,
  caseId,
  charge,
  exactPost,
  example,
  limit,
  rank,
  reply,
  sha,
  syntheticKey,
  usage,
  utc,
  version,
} from './test-fixtures/ranking-decisions/campaign.ts';
import { decisionsEvaluation } from './test-fixtures/ranking-decisions/evaluation.ts';
import {
  decisionsHttps,
  type CapturedPost,
} from './test-fixtures/ranking-decisions/https.ts';

const execute = promisify(execFile);
const expectedBytes = 7271;
const expectedSha =
  '10c0a89bb1a0841494e214f4fd264e7c3468de313cbb1d7fa570b2d5ace73d21';
const expectedInputSha =
  '742bdf99849102b281f5d61ff242367b333ede63f76f4bb0082aa020ef18600a';
afterEach(() => vi.unstubAllEnvs());

function expectRank(result: unknown, starts: number, reused: boolean) {
  expect(result).toMatchObject({
    kind: 'completed',
    trace: {
      schemaVersion: version,
      mode: 'controlled_offline',
      metrics: { observedStarts: starts, accepted: 1 },
      cases: [{ caseId, disposition: 'ranked', result: rank, reused }],
    },
  });
}

function expectNoRank(result: unknown, starts: number) {
  expect(result).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: { observedStarts: starts, accepted: 0 },
      cases: [{ caseId, disposition: 'unranked' }],
    },
  });
}

function expectPost(post: CapturedPost | undefined) {
  if (!post) {
    throw new Error('No physical Gemini POST reached the controlled listener');
  }
  const { message, body } = post;
  const { method, url, headers, socket } = message;
  expect({
    method,
    url,
    host: headers.host,
    length: headers['content-length'],
    type: headers['content-type'],
    key: headers['x-goog-api-key'],
    localAddress: socket.localAddress,
    sni: socket instanceof TLSSocket ? socket.servername : null,
  }).toEqual({
    method: 'POST',
    url: '/v1beta/decisions',
    host: authority,
    length: String(expectedBytes),
    type: 'application/json',
    key: syntheticKey,
    localAddress: '127.0.0.1',
    sni: authority,
  });
  expect(headers.authorization).toBeUndefined();
  expect(body).toEqual(exactPost);
}

function sendRank({ response }: CapturedPost) {
  response.end(reply());
}

function requireValue(result: unknown) {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('kind' in result) ||
    result.kind !== 'ok' ||
    !('value' in result)
  ) {
    throw new Error(
      'Expected successful public Gemini preparation: ' +
        JSON.stringify(result),
    );
  }
  return result.value;
}

function prepareAttempt() {
  const project: unknown = Reflect.get(core, 'prepareRankingDecisionsInputV1');
  const prepare: unknown = Reflect.get(
    agent,
    'prepareRankingDecisionsAttemptV1',
  );
  if (typeof project !== 'function' || typeof prepare !== 'function') {
    throw new Error('Pending public Gemini preparation exports');
  }
  const { command } = campaign('synthetic-agent-permit');
  const input: unknown = Reflect.apply(project, undefined, [
    example.profile,
    {
      ...example.vacancy,
      caseId,
      datasetId: command.manifest.datasetId,
      campaignId: command.manifest.campaignId,
    },
  ]);
  const made: unknown = Reflect.apply(prepare, undefined, [
    requireValue(input),
    command.manifest.profile,
  ]);
  return requireValue(made);
}

it('permits one real Gemini POST when the authorized callback is invoked twice', async () => {
  const run: unknown = Reflect.get(agent, 'runRankingDecisionsAttemptV1');
  if (typeof run !== 'function') {
    throw new Error('Pending Agent export runRankingDecisionsAttemptV1');
  }
  const server = await decisionsHttps(sendRank);
  const signal = new AbortController().signal;
  const controls = {
    now: () => 1,
    signal,
    executionDeadlineMs: 2000,
    cleanupDeadlineMs: 3000,
    credential: syntheticKey,
    offlineTransport: server.transport,
  };
  type Start = (permit: {
    signal: AbortSignal;
    expiresAtMs: number;
    isCurrent: () => boolean;
  }) => boolean;
  for (const isCurrent of [false, true]) {
    const starts: boolean[] = [];
    const output: unknown = await Reflect.apply(run, undefined, [
      prepareAttempt(),
      {
        ...controls,
        attemptId: isCurrent ? 'authorized-attempt' : 'stale-attempt',
        authorizeAndStart(start: Start) {
          const permit = {
            signal,
            expiresAtMs: 2000,
            isCurrent: () => isCurrent,
          };
          starts.push(start(permit), start(permit));
          return Promise.resolve();
        },
      },
    ]);
    expect(starts).toEqual([isCurrent, false]);
    expect(server.requests).toHaveLength(Number(isCurrent));
    if (isCurrent) {
      expectPost(server.requests[0]);
      expect(output).toMatchObject({ observation: { result: rank } });
    }
  }
  const prepared = z
    .object({ request: z.record(z.string(), z.unknown()) })
    .loose()
    .parse(prepareAttempt());
  const forged = {
    ...prepared,
    request: { ...prepared.request, bodySha256: sha('different request') },
  };
  await Promise.resolve(
    Reflect.apply(run, undefined, [
      forged,
      {
        ...controls,
        attemptId: 'mismatched-witness',
        authorizeAndStart(start: Start) {
          expect(
            start({ signal, expiresAtMs: 2000, isCurrent: () => true }),
          ).toBe(false);
          return Promise.resolve();
        },
      },
    ]),
  );
  expect(server.requests).toHaveLength(1);
}, 10_000);

it('sends the exact Decisions oracle through a one-use durable permit', async () => {
  expect(exactPost.length).toBe(expectedBytes);
  expect(sha(exactPost)).toBe(expectedSha);
  const fixtureInput = z
    .object({ input: z.string() })
    .parse(JSON.parse(exactPost.toString()));
  expect(Buffer.byteLength(fixtureInput.input)).toBe(3154);
  expect(sha(fixtureInput.input)).toBe(expectedInputSha);
  let redirect = false;
  const env = await decisionsEvaluation(async (post) => {
    if (redirect) {
      post.response.writeHead(307, { location: '/redirected' });
      post.response.end('{}');
      return;
    }
    await inspectBeforeReply();
    sendRank(post);
  });
  const inspectBeforeReply = async (): Promise<void> => {
    const journal = await env.attempts();
    expect(journal.size).toBe(1);
    expect(journal.docs[0]?.data()).toMatchObject({
      schemaVersion: version,
      state: 'authorized',
      charge,
      request: {
        bodySha256: expectedSha,
        bodyBytes: expectedBytes,
        inputSha256: expectedInputSha,
      },
    });
    expect(await env.balance()).toEqual({
      'requests-minute': 3,
      'requests-day': 3,
      'input-minute': limit.inputTokens - 8033,
      'combined-grant': limit.combinedTokens - 8033,
    });
  };
  const approved = campaign('decisions-exact-post');
  expectRank(await env.run(approved), 1, false);
  expect(env.server.errors).toEqual([]);
  expect(env.server.requests).toHaveLength(1);
  expectPost(env.server.requests[0]);
  expect(await env.balance()).toEqual({
    'requests-minute': 3,
    'requests-day': 3,
    'input-minute': limit.inputTokens - 871,
    'combined-grant': limit.combinedTokens - 871,
  });
  expect((await env.attempts()).docs[0]?.data()).toMatchObject({
    state: 'settled',
    receipt: { observedStart: true, metering: { exact: usage } },
  });

  const earlierCa = z
    .object({ syntheticCaDer: z.string() })
    .parse(
      JSON.parse(
        readFileSync(
          new URL(
            '../../../../packages/agent/src/test-fixtures/b1/synthetic-tls.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    ).syntheticCaDer;
  const wrongTrust = new X509Certificate(
    Buffer.from(earlierCa, 'base64'),
  ).toString();
  const tlsFailure = campaign('decisions-untrusted-tls');
  const tlsControls = env.effects(tlsFailure);
  expectNoRank(
    await invoke(tlsFailure.command, {
      ...tlsControls,
      offlineTransport: { ...tlsControls.offlineTransport, ca: wrongTrust },
    }),
    0,
  );
  expect(env.server.requests).toHaveLength(1);

  const bounded = campaign('decisions-narrow-budget');
  const noBudget = {
    ...bounded.command,
    commandLimit: { ...limit, inputTokens: 8032, combinedTokens: 8032 },
  };
  const attemptCount = (await env.attempts()).size;
  expectNoRank(await invoke(noBudget, env.effects(bounded)), 0);
  const tooLarge = structuredClone(example.vacancy);
  const text = 'Process "' + 'a'.repeat(34_000) + '" as one test event.';
  tooLarge.observation.content.description = {
    coverage: 'full_as_supplied',
    format: 'text',
    original: text,
    text,
  };
  expectNoRank(
    await env.run(
      campaign('decisions-wire-too-large', example.profile, tooLarge),
    ),
    0,
  );
  expect((await env.attempts()).size).toBe(attemptCount);
  expect(env.server.requests).toHaveLength(1);

  redirect = true;
  const stopped = campaign('decisions-no-redirect');
  const effects = env.effects(stopped);
  const resolve = vi.spyOn(effects.offlineTransport, 'resolve');
  expectNoRank(await invoke(stopped.command, effects), 1);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve.mock.calls[0]?.[0]).toBe(authority);
  expect(env.server.requests).toHaveLength(2);
  resolve.mockRestore();
}, 90_000);

it('reuses only confirmed compatible Gemini work across interruption', async () => {
  const arrived = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const env = await decisionsEvaluation(async (post) => {
    arrived.resolve(undefined);
    await release.promise;
    sendRank(post);
  }, 1);
  const scenario = campaign('decisions-compatible-reuse');
  const active = env.run(scenario);
  try {
    expect(
      await Promise.race([
        arrived.promise.then(() => 'physical-post'),
        active.then((result) => ({ completedBeforePost: result })),
      ]),
    ).toBe('physical-post');
    expect(await env.run(scenario)).toMatchObject({ kind: 'refused' });
    expect(env.server.requests).toHaveLength(1);
    env.loseNextSettlementAck();
  } finally {
    release.resolve(undefined);
  }
  expectRank(await active, 1, false);
  expect(env.lostAcknowledgements()).toBe(1);
  const balance = await env.balance();
  expectRank(await env.run(scenario), 0, true);
  expectRank(await env.run(scenario, 'ordinary-restart'), 0, true);
  const changedProfile = {
    ...example.profile,
    profileRevision: 'synthetic-private-profile-edited',
  };
  expectNoRank(
    await env.run(
      campaign(scenario.command.manifest.campaignId, changedProfile),
      'changed-profile',
    ),
    0,
  );
  env.invalidate();
  expectNoRank(await env.run(scenario, 'stale-current-applicability'), 0);
  expect(await env.balance()).toEqual(balance);
  expect(env.server.requests).toHaveLength(1);
  expect((await env.attempts()).size).toBe(1);
}, 90_000);

it('cannot reuse a historical GPT-OSS row or dispatch on its allowance', async () => {
  const historic = await rankingFixture(
    ({ response }) => {
      response.end(historicalReply(JSON.stringify(historicalRank)));
      return Promise.resolve();
    },
    { caseId },
  );
  const name = 'shared-synthetic-campaign';
  const old = historic.campaign(name);
  expect(await invoke(old.command, old.effects())).toMatchObject({
    kind: 'completed',
    trace: { metrics: { accepted: 1, observedStarts: 1 } },
  });
  const gemini = campaign(name);
  const server = await decisionsHttps(sendRank);
  expectNoRank(
    await invoke(gemini.command, {
      ...old.effects(),
      offlineTransport: server.transport,
      verifyCapability: () => Promise.resolve(gemini.capability),
      readInputs: () =>
        Promise.resolve({ profile: gemini.profile, inputs: gemini.inputs }),
    }),
    0,
  );
  expect(historic.server.requests).toHaveLength(1);
  expect(server.requests).toHaveLength(0);
  expect((await historic.db.collection('screeningAttempts').get()).size).toBe(
    1,
  );
}, 90_000);

it('retains the possible debit when an interrupted Gemini sender loses applicability', async () => {
  const arrived = Promise.withResolvers<CapturedPost>();
  const env = await decisionsEvaluation((post) => {
    arrived.resolve(post);
  });
  const scenario = campaign('decisions-stale-interrupted');
  const active = env.run(scenario);
  const post = await Promise.race([
    arrived.promise,
    active.then((result) => ({ result })),
  ]);
  if (!('response' in post)) {
    throw new Error(
      'Expected a physical attempt before interruption: ' +
        JSON.stringify(post.result),
    );
  }
  env.invalidate();
  post.response.destroy();
  expectNoRank(await active, 1);
  expect(env.server.requests).toHaveLength(1);
  expect(await env.balance()).toEqual({
    'requests-minute': 3,
    'requests-day': 3,
    'input-minute': limit.inputTokens - 8033,
    'combined-grant': limit.combinedTokens - 8033,
  });
  expect((await env.attempts()).docs[0]?.data()).toMatchObject({
    metering: { effectiveDebit: charge },
  });
  expectNoRank(await env.run(scenario, 'restart-after-interruption'), 0);
  expect(env.server.requests).toHaveLength(1);
}, 90_000);

it('withholds an attributable reply when settlement cannot be confirmed and closes on known store loss', async () => {
  const arrived = Promise.withResolvers<CapturedPost>();
  const env = await decisionsEvaluation((post) => {
    arrived.resolve(post);
  });
  const scenario = campaign('decisions-unconfirmed-settlement');
  const active = env.run(scenario);
  const post = await Promise.race([
    arrived.promise,
    active.then((result) => ({ result })),
  ]);
  if (!('response' in post)) {
    throw new Error(
      'Expected the authorized POST before simulating store loss: ' +
        JSON.stringify(post.result),
    );
  }
  env.denyMutations();
  sendRank(post);
  expectNoRank(await active, 1);
  const rows = await env.db.collection('screeningWork').get();
  expect(rows.docs.map((row) => row.data())).toMatchObject([
    { accepted: null },
  ]);
  const retained = await env.balance();
  expect(retained).toEqual({
    'requests-minute': 3,
    'requests-day': 3,
    'input-minute': limit.inputTokens - 8033,
    'combined-grant': limit.combinedTokens - 8033,
  });
  env.allowMutations();
  env.advance(421_000);
  env.loseStore();
  const lost = await env.run(campaign('decisions-closed-on-store-loss'));
  expect(lost).not.toMatchObject({ trace: { metrics: { accepted: 1 } } });
  expect((await env.attempts()).size).toBe(1);
  expect(await env.balance()).toEqual(retained);
  expect(env.server.requests).toHaveLength(1);
}, 90_000);

it('bounds Gemini retry and defers outside verified eligibility', async () => {
  let rateLimitAt: number | undefined;
  let mode: 'transient' | 'trusted' | 'untrusted' | 'invalid' | 'refused' =
    'transient';
  const handled = await decisionsEvaluation((post): void => {
    const { response } = post;
    if (mode === 'transient') {
      response.writeHead(503);
      response.end('{}');
    } else if (mode === 'trusted' && rateLimitAt === undefined) {
      rateLimitAt = handled.effects(timed).utcNow();
      response.writeHead(429, { 'Retry-After': '60' });
      response.end('{}');
    } else if (mode === 'untrusted') {
      response.writeHead(429, { 'Retry-After': 'soon' });
      response.end('{}');
    } else if (mode === 'invalid') {
      response.end('{"answers":{}}');
    } else if (mode === 'refused') {
      response.writeHead(400);
      response.end('{"error":{"code":"safety","message":"Synthetic block"}}');
    } else {
      sendRank(post);
    }
  }, 8);
  const transient = campaign('decisions-transient');
  const initial = await handled.run(transient);
  expect(initial).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: {
        possibleStarts: 2,
        observedStarts: 2,
        additionalAttempts: 1,
        accepted: 0,
      },
    },
  });
  expect(handled.server.requests).toHaveLength(2);
  let journal = await handled.attempts();
  expect(journal.size).toBe(2);
  expect(journal.docs.map((attempt) => attempt.data())).toMatchObject([
    { charge, state: 'settled' },
    { charge, state: 'settled' },
  ]);
  expect(await handled.balance()).toMatchObject({
    'requests-minute': 6,
    'requests-day': 6,
    'input-minute': limit.inputTokens - 2 * 8033,
  });
  expectNoRank(await handled.run(transient), 0);

  mode = 'trusted';
  const timed = campaign('decisions-rate-limited');
  const deferred = await handled.run(timed);
  if (rateLimitAt === undefined) {
    throw new Error(
      'Expected the trusted 429 attempt: ' + JSON.stringify(deferred),
    );
  }
  const eligibleAt = rateLimitAt + 60_000;
  expect(deferred).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: { observedStarts: 1, additionalAttempts: 0 },
      cases: [{ caseId, nextEligibleAtMs: eligibleAt }],
    },
  });
  expectNoRank(await handled.run(timed, 'restart-before-cooldown'), 0);
  expect(handled.server.requests).toHaveLength(3);
  handled.advance(60_000);
  const resumed = await handled.run(timed, 'restart-after-cooldown');
  expectRank(resumed, 1, false);
  const evidence = z
    .object({
      trace: z.object({
        cases: z.tuple([
          z.object({
            firstAttemptId: z.string(),
            acceptedAttemptId: z.string(),
          }),
        ]),
      }),
    })
    .parse(resumed).trace.cases[0];
  expect(evidence.firstAttemptId).not.toBe(evidence.acceptedAttemptId);
  const firstRateLimitReceipt = (
    await handled.db
      .collection('screeningAttempts')
      .doc(evidence.firstAttemptId)
      .get()
  ).data();
  expect(firstRateLimitReceipt).toMatchObject({
    state: 'settled',
    receipt: { status: 429 },
    charge,
  });
  for (const stop of ['invalid', 'refused', 'untrusted'] as const) {
    mode = stop;
    const scenario = campaign('decisions-stop-' + stop);
    const before = handled.server.requests.length;
    expectNoRank(await handled.run(scenario), 1);
    expect(await handled.run(scenario)).not.toMatchObject({
      trace: { metrics: { accepted: 1 } },
    });
    expect(handled.server.requests).toHaveLength(before + 1);
  }
  journal = await handled.attempts();
  expect(journal.size).toBe(7);
  expect(handled.server.requests).toHaveLength(7);
  expect(
    handled.server.requests.every(({ body }) => body.equals(exactPost)),
  ).toBe(true);
}, 90_000);

function runCli(entry: string, preload: string, manifest: string) {
  return execute(
    process.execPath,
    [
      ...(entry.endsWith('.ts') ? ['--conditions=@job-scout/source'] : []),
      '--import',
      pathToFileURL(preload).href,
      entry,
      '--target',
      'evaluation',
      '--manifest',
      manifest,
    ],
    {
      timeout: 25_000,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        JOBSCOUT_ENV: 'test',
        JOBSCOUT_PROVIDER_MODE: 'offline',
        METADATA_SERVER_DETECTION: 'none',
        GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
      },
    },
  ).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: unknown) =>
      z
        .object({
          code: z.union([z.number(), z.string()]),
          stdout: z.string(),
          stderr: z.string(),
        })
        .parse(error),
  );
}

it('runs the Gemini source and emitted CLI with zero external effects', async () => {
  const env = await decisionsEvaluation(sendRank, 1);
  const scenario = campaign('decisions-source-and-emitted');
  const { command, capability, inputs, profile } = scenario;
  const root = await mkdtemp(join(tmpdir(), 'jobscout-decisions-cli-'));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const catalogDir = join(root, 'fixtures', 'screening');
  await mkdir(catalogDir, { recursive: true });
  const inputsFile = join(catalogDir, version + '.inputs.json');
  const profileFile = join(catalogDir, 'profile.json');
  await writeFile(profileFile, JSON.stringify(profile), { mode: 0o600 });
  await writeFile(inputsFile, JSON.stringify(inputs), { mode: 0o600 });
  const preload = join(root, 'observe-effects.mjs');
  await writeFile(
    preload,
    [
      "import fs from 'node:fs/promises';",
      "import net from 'node:net';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'Date.now = () => ' + String(utc) + ';',
      'const open = fs.open;',
      'fs.open = function (file, ...args) {',
      '  if (/(?:held-out|labels|adjudication|scripts).*\\.json$/i.test(String(file))) {',
      '    process.stderr.write("Unexpected independent reference access\\n");',
      '    throw new Error("Unexpected independent reference access");',
      '  }',
      '  return open.call(this, file, ...args);',
      '};',
      'const connect = net.Socket.prototype.connect;',
      'net.Socket.prototype.connect = function (...args) {',
      '  const options = Array.isArray(args[0]) ? args[0][0] : args[0];',
      '  if (!options || options.host !== "127.0.0.1") {',
      '    process.stderr.write("Non-loopback connection refused\\n");',
      '    throw new Error("Non-loopback connection refused");',
      '  }',
      '  return connect.apply(this, args);',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n'),
  );
  const { hubUrl, ...store } = env.target.store;
  const file = {
    command,
    capability,
    catalogRoot: root,
    store: { ...store, hubPort: Number(new URL(hubUrl).port) },
    transport: { port: env.server.transport.port, ca: env.server.transport.ca },
  };
  const manifest = join(root, 'controlled-manifest.json');
  await writeFile(manifest, JSON.stringify(file), { mode: 0o600 });
  const source = fileURLToPath(
    new URL('./durable-evaluation-cli.ts', import.meta.url),
  );
  const dist = fileURLToPath(
    new URL('../../dist/screening/durable-evaluation-cli.js', import.meta.url),
  );
  const controls = env.effects(scenario);
  for (const data of [
    { inputs: { ...inputs, revision: 'foreign-catalog-revision' }, profile },
    { inputs, profile: { ...profile, profileRevision: 'different-profile' } },
  ]) {
    expect(
      await invoke(command, {
        ...controls,
        readInputs: () => Promise.resolve(data),
      }),
    ).toMatchObject({ kind: 'refused' });
  }
  expect(env.loadCredential).not.toHaveBeenCalled();
  expect(env.server.requests).toHaveLength(0);
  const refusedFile = join(root, 'refused-manifest.json');
  await writeFile(
    refusedFile,
    JSON.stringify({
      ...file,
      capability: { ...capability, campaignDigest: sha('foreign binding') },
    }),
    { mode: 0o600 },
  );
  const refused = await runCli(source, preload, refusedFile);
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({ status: 'refused' });
  expect(env.server.requests).toHaveLength(0);

  const buildOptions = {
    cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
    timeout: 120_000,
    windowsHide: true,
  };
  const build = [
    '--filter',
    '@job-scout/worker...',
    '--workspace-concurrency=1',
    'run',
    'build',
  ];
  if (process.platform === 'win32') {
    await execute('cmd.exe', ['/d', '/c', 'pnpm.cmd', ...build], buildOptions);
  } else {
    await execute('pnpm', build, buildOptions);
  }
  const admitted = await runCli(source, preload, manifest);
  const resumed = await runCli(dist, preload, manifest);
  const parse = z.object({
    status: z.string(),
    schemaVersion: z.string(),
    observedStarts: z.number(),
    accepted: z.number(),
  });
  expect(
    [admitted, resumed].map(({ code, stdout }) => ({
      code,
      ...parse.parse(JSON.parse(stdout)),
    })),
  ).toEqual([
    {
      code: 0,
      status: 'completed',
      schemaVersion: version,
      observedStarts: 1,
      accepted: 1,
    },
    {
      code: 0,
      status: 'completed',
      schemaVersion: version,
      observedStarts: 0,
      accepted: 1,
    },
  ]);
  for (const output of [refused, admitted, resumed]) {
    expect(output.stderr).toBe('');
    expect(output.stdout).not.toContain(root);
    expect(output.stdout).not.toContain(syntheticKey);
    expect(output.stdout).not.toContain('Build APIs');
    expect(output.stdout).not.toContain(caseId);
  }
  expect(env.server.errors).toEqual([]);
  expect(env.server.requests).toHaveLength(1);
  expectPost(env.server.requests[0]);
  expect((await env.attempts()).size).toBe(1);
  const rows = await env.db.collection('screeningWork').get();
  expect(rows.docs.map((row) => row.data())).toMatchObject([
    { accepted: rank },
  ]);
}, 200_000);
