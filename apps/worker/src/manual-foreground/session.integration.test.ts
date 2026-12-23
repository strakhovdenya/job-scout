import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { rankingDecisionsAllowanceSchema } from '@job-scout/core';
import { createFirestore } from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  meterBinding,
  openingAllowance,
  reply,
  syntheticKey,
} from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from '../screening/test-fixtures/source-ranking/emulator.ts';
import { observation } from '../screening/test-fixtures/source-ranking/records.ts';
import { foregroundFixture, vacancies } from './fixtures.ts';
import { persistentFixture } from './persistent-fixture.ts';
import {
  runForeground,
  type ForegroundEffects,
  type ForegroundInput,
} from './session.ts';

async function readReport(root: string) {
  const files = (await readdir(root)).filter((file) => file.endsWith('.md'));
  expect(files).toHaveLength(1);
  const [file] = files;
  if (!file) {
    throw new Error('Expected the private report');
  }
  return { file, markdown: await readFile(join(root, file), 'utf8') };
}

it('uses committed status and continues retained work when collection is deferred', async () => {
  const jobs = vacancies(12);
  const env = await sourceFixture(2, ({ response }) => {
    const body = reply()
      .replace('"score":3.74609375', '"score":0.74609375')
      .replace(
        '"0":0,"1":0,"2":0,"3":0.25390625,"4":0.74609375',
        '"0":0.25390625,"1":0.74609375,"2":0,"3":0,"4":0',
      );
    response.end(body);
  });
  const { input, effects, refusedIds, heldIds } = await foregroundFixture(jobs);
  refusedIds.add(110);
  heldIds.add(111);
  const effectsWithTransport = {
    ...effects,
    offlineTransport: env.server.transport,
  };
  const first = await runForeground(input, effectsWithTransport);
  expect(first.coverage).toMatchObject({
    observed: 12,
    freshAvailable: 10,
    freshUnavailable: 1,
    newlyRanked: 1,
    unranked: 9,
  });
  expect(env.server.requests).toHaveLength(1);
  const rows = await env.db.collection('ingestionVacancies').get();
  expect(rows.size).toBe(12);
  expect(
    rows.docs.filter((row) => row.get('availability.state') === 'open'),
  ).toHaveLength(10);
  expect(
    rows.docs.filter((row) => row.get('availability.state') === 'closed'),
  ).toHaveLength(1);
  const { markdown } = await readReport(input.privateRoot);
  for (const job of jobs.slice(0, 10)) {
    expect(markdown).toContain(job.jobTitle);
  }
  expect(markdown).not.toContain('Synthetic vacancy 110');
  expect(markdown).not.toContain('Synthetic vacancy 111');
  expect(markdown).toContain('Unranked vacancies');
  expect(markdown).toMatch(/\b14\.9\b/u);
  const getCount = effects.dispatchSource.mock.calls.length;
  const second = await runForeground(
    { ...input, sessionId: randomUUID() },
    effectsWithTransport,
  );
  expect(second.coverage.reused).toBe(1);
  expect(effects.dispatchSource).toHaveBeenCalledTimes(getCount);
  expect(env.server.requests.length).toBeLessThanOrEqual(2);
});

it('runs collection-only without AI', async () => {
  const env = await sourceFixture(1, () => {
    throw new Error('Unexpected collection-only POST');
  });
  const { input, effects } = await foregroundFixture();
  await expect(
    runForeground(
      { ...input, collectionOnly: true },
      {
        ...effects,
        offlineTransport: env.server.transport,
      },
    ),
  ).resolves.toMatchObject({ coverage: { freshAvailable: 1, newlyRanked: 0 } });
  expect(effects.dispatchSource).toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
  expect(env.server.requests).toHaveLength(0);
});

it('stops new dispatch when a source response consumes the final work window', async () => {
  const env = await sourceFixture(1, () => {
    throw new Error('Unexpected POST past the work cutoff');
  });
  const fixture = await foregroundFixture();
  const input = {
    ...fixture.input,
    limits: {
      ...fixture.input.limits,
      elapsedMs: 42_000,
      finalizationMs: 30_000,
    },
  };
  await expect(
    runForeground(input, {
      ...fixture.effects,
      offlineTransport: env.server.transport,
      async dispatchSource(request) {
        const response = await fixture.effects.dispatchSource(request);
        fixture.advance(12_000);
        return response;
      },
    }),
  ).resolves.toMatchObject({ outcome: 'deferred' });
  expect(fixture.effects.dispatchSource).toHaveBeenCalledTimes(1);
  expect(fixture.effects.loadCredential).not.toHaveBeenCalled();
  expect(env.server.requests).toHaveLength(0);
  expect(fixture.effects.now()).toBeLessThan(input.limits.elapsedMs);
});

it('refuses a second active owner before another request or snapshot', async () => {
  const { input, effects } = await foregroundFixture();
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const env = await sourceFixture(2, async ({ response }) => {
    entered.resolve(undefined);
    await release.promise;
    response.end(reply());
  });
  const transport = { ...effects, offlineTransport: env.server.transport };
  const first = runForeground(input, transport);
  try {
    await Promise.race([entered.promise, first]);
    const calls = effects.dispatchSource.mock.calls.length;
    const duplicate = await runForeground(input, transport);
    expect(duplicate.publication).toBe('none');
    expect(effects.dispatchSource).toHaveBeenCalledTimes(calls);
    expect(env.server.requests).toHaveLength(1);
  } finally {
    release.resolve(undefined);
    await first;
  }
  await readReport(input.privateRoot);
});

it('resumes current storage and closes dispatch on stale or lost lineage', async () => {
  const { input, effects, controller } = await foregroundFixture(vacancies(2));
  const env = await sourceFixture(1, ({ response }) => {
    controller.abort();
    response.destroy();
  });
  const transport = { ...effects, offlineTransport: env.server.transport };
  await expect(runForeground(input, transport)).resolves.toMatchObject({
    outcome: 'interrupted',
  });
  expect(env.server.requests).toHaveLength(1);
  const debited = await env.balance();
  expect(
    debited?.meters.find((meter) => meter.id === 'requests-day')?.remaining,
  ).toBe(0);
  expect((await env.db.collection('ingestionVacancies').get()).size).toBe(2);

  const resumed = await runForeground(input, {
    ...transport,
    signal: new AbortController().signal,
  });
  expect(resumed.coverage.newlyRanked).toBe(0);
  expect(env.server.requests).toHaveLength(1);
  expect(await env.balance()).toEqual(debited);
  const attempts = await env.attempts();
  expect(attempts.size).toBe(1);

  const { docs } = await env.db.collection('screeningQuota').get();
  expect(docs.length).toBeGreaterThan(0);
  for (const row of docs) {
    await row.ref.delete();
  }
  await runForeground(
    { ...input, sessionId: randomUUID() },
    {
      ...transport,
      signal: new AbortController().signal,
    },
  );
  expect(env.server.requests).toHaveLength(1);
  expect((await env.attempts()).size).toBe(1);
});

it('publishes the maximum admitted view and reconciles lost acknowledgement', async () => {
  const jobs = vacancies(300);
  const env = await sourceFixture(1, ({ response }) => {
    response.end(reply());
  });
  const fixture = await foregroundFixture([]);
  const { input } = fixture;
  for (let offset = 0; offset < jobs.length; offset += 20) {
    await env.ingest(
      jobs
        .slice(offset, offset + 20)
        .map((job) => observation(String(job.id), { title: job.jobTitle })),
    );
  }
  const effects = {
    ...fixture.effects,
    offlineTransport: env.server.transport,
  };
  const commitNoReplace = vi.fn(
    async (stagedPath: string, finalPath: string) => {
      await link(stagedPath, finalPath);
      throw new Error('Synthetic lost link acknowledgement');
    },
  );
  await runForeground(input, { ...effects, reportFiles: { commitNoReplace } });
  expect(commitNoReplace).toHaveBeenCalledTimes(1);
  const published = await readReport(input.privateRoot);
  for (const job of jobs) {
    expect(
      published.markdown.split(job.jobTitle).length,
    ).toBeGreaterThanOrEqual(2);
  }
  expect(Buffer.byteLength(published.markdown)).toBeLessThanOrEqual(
    input.limits.reportBytes,
  );
  expect(env.server.requests).toHaveLength(1);

  fixture.advance(1_000);
  await expect(runForeground(input, effects)).resolves.toMatchObject({
    publication: 'reconciled',
  });
  expect(await readReport(input.privateRoot)).toEqual(published);
  expect(env.server.requests).toHaveLength(1);
});

it('withholds on failed cleanup and keeps deleted material unavailable', async () => {
  const env = await sourceFixture(1, ({ response }) => {
    response.end(reply());
  });
  const fixture = await foregroundFixture();
  const effects = {
    ...fixture.effects,
    offlineTransport: env.server.transport,
  };
  await runForeground(fixture.input, effects);
  fixture.advance(72 * 60 * 60 * 1_000 + 1);
  const empty = await foregroundFixture([]);
  const afterExpiry = {
    ...effects,
    lookupSource: empty.effects.lookupSource,
    dispatchSource: empty.effects.dispatchSource,
  };
  const sessionId = randomUUID();
  const remove = vi.fn(() =>
    Promise.reject(new Error('Synthetic removal failure')),
  );
  await expect(
    runForeground(
      { ...fixture.input, sessionId },
      {
        ...afterExpiry,
        reportFiles: { remove },
      },
    ),
  ).resolves.toMatchObject({ publication: 'withheld' });
  expect(remove).toHaveBeenCalled();
  await runForeground({ ...fixture.input, sessionId }, afterExpiry);
  expect((await env.db.collection('ingestionVacancies').get()).empty).toBe(
    true,
  );
  const files = await readdir(fixture.input.privateRoot);
  for (const file of files.filter((entry) => entry.endsWith('.md'))) {
    expect(
      await readFile(join(fixture.input.privateRoot, file), 'utf8'),
    ).not.toContain('Synthetic vacancy 100');
  }
  expect(env.server.requests).toHaveLength(1);
});

it.each([
  'apps/worker/src/manual-foreground/cli.ts',
  'apps/worker/dist/manual-foreground/cli.js',
])(
  'runs the source and emitted foreground entry offline (%s)',
  async (entry) => {
    const run = promisify(execFile);
    const { input } = await foregroundFixture();
    const preload = join(dirname(input.profilePath), 'loopback-only.mjs');
    await writeFile(
      preload,
      `
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!options || options.host !== '127.0.0.1') {
    process.stderr.write('Unexpected external connection\\n');
    throw new Error('Unexpected external connection');
  }
  return connect.apply(this, args);
};
syncBuiltinESMExports();
`,
    );
    const env = {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      JOBSCOUT_ENV: 'test',
      JOBSCOUT_PROVIDER_MODE: 'offline',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
      METADATA_SERVER_DETECTION: 'none',
    };
    const { stdout, stderr } = await run(
      process.execPath,
      [
        '--conditions=@job-scout/source',
        '--import',
        pathToFileURL(preload).href,
        entry,
        '--profile',
        input.profilePath,
        '--report-root',
        input.privateRoot,
        '--collection-only',
      ],
      { env, timeout: 15_000 },
    );
    expect(JSON.parse(stdout)).toMatchObject({ coverage: { newlyRanked: 0 } });
    expect(stderr).toBe('');
    expect(stdout + stderr).not.toContain(input.privateRoot);
    expect(stdout + stderr).not.toContain('Synthetic vacancy');
  },
);

it('keeps owner ledger synchronized when a command closes with zero debit', async () => {
  const dayMs = 86_400_000;
  const initialRemaining = 76;
  const fixture = await foregroundFixture(vacancies(2));
  const emulator = await persistentFixture();
  vi.stubEnv('FIRESTORE_EMULATOR_HOST', '127.0.0.1:8083');
  vi.stubEnv('JOBSCOUT_DIRECT_RANKING', '0');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const firstUtc = fixture.effects.utcNow();
  const activation = {
    ownerApproval: 'synthetic-owner-approval',
    sourcePermission: 'synthetic-source-permission',
    providerTerms: 'synthetic-provider-terms',
    dataHandling: 'synthetic-data-handling',
    quotaContinuity: 'synthetic-quota-continuity',
    credentialReference: 'synthetic-credential-reference',
  };
  const input: ForegroundInput = {
    ...fixture.input,
    mode: 'owner_first_test',
    target: emulator.target,
    activation,
    store: {
      hubUrl: emulator.store.hubUrl,
      storageRoot: emulator.store.storageRoot,
    },
    settings: {
      ...fixture.input.settings,
      policy: fixture.input.settings.policy
        ? { ...fixture.input.settings.policy, ai: 'allowed' }
        : null,
    },
    limits: { ...fixture.input.limits, requests: 2 },
  };
  const bounds = {
    purpose: 'owner_first_test',
    datasetId: input.datasetId,
    projectId: input.target.googleCloudProject,
    profilePath: input.profilePath,
    privateRoot: input.privateRoot,
    volumeId: emulator.store.volumeId,
    hubUrl: emulator.store.hubUrl,
    storageRoot: emulator.store.storageRoot,
    startsAtMs: firstUtc - 1_000,
    expiresAtMs: firstUtc + 4 * dayMs,
  };
  const opening = openingAllowance(initialRemaining);
  const allowance = {
    ...opening,
    nextEligibleAtMs: firstUtc,
    meters: opening.meters
      .filter(
        (meter) => meter.id === 'requests-day' || meter.id === 'combined-grant',
      )
      .map((meter) => ({
        ...meter,
        id: meter.unit === 'requests' ? 'first-test-request-grant' : meter.id,
        startsAtMs: firstUtc - 1_000,
        endsAtMs: firstUtc + 3 * dayMs,
        localAuthorizationId: 'synthetic-finite-grant',
        localAuthorizationCeiling: meter.remaining,
      })),
  };
  const credentialDigest = createHash('sha256')
    .update(syntheticKey)
    .digest('hex');
  const approval = {
    ...bounds,
    ...meterBinding,
    credentialReference: activation.credentialReference,
    credentialDigest,
    sessionId: input.sessionId,
  };
  const evidence = new Map<string, unknown>([
    [activation.ownerApproval, approval],
    [
      activation.sourcePermission,
      {
        ...bounds,
        source: 'jobicy',
        revision: input.settings.policy?.revision,
        operations: ['collect', 'status', 'store', 'display', 'ai'],
      },
    ],
    [
      activation.providerTerms,
      { ...bounds, ...meterBinding, tier: 'free', billingEnabled: false },
    ],
    [activation.dataHandling, { ...bounds, ...meterBinding, allowed: true }],
    [
      activation.quotaContinuity,
      {
        ...bounds,
        ...meterBinding,
        allowance,
        inputHeadroom: { unit: 'utf8_bytes_with_framing', framingTokens: 762 },
      },
    ],
  ]);

  const ledgerPath = join(
    dirname(input.profilePath),
    '.jobscout-first-test-ledger',
  );
  async function readLedgerRemaining() {
    const raw = await readFile(ledgerPath, 'ascii');
    return parseInt(raw.slice(64), 10);
  }
  async function readQuotaRemaining() {
    const db = createFirestore(input.target);
    try {
      const snapshot = await db.collection('screeningQuota').get();
      expect(snapshot.size).toBe(1);
      const doc = snapshot.docs[0];
      if (!doc) {
        throw new Error('Expected screeningQuota document');
      }
      const parsed = rankingDecisionsAllowanceSchema.parse(
        doc.get('allowance'),
      );
      const meter = parsed.meters.find((entry) => entry.unit === 'requests');
      if (!meter) {
        throw new Error('Expected requests meter in screeningQuota');
      }
      return { ref: doc.ref, allowance: parsed, remaining: meter.remaining };
    } finally {
      await db.terminate();
    }
  }

  const sendDecisions = vi.fn<NonNullable<ForegroundEffects['sendDecisions']>>(
    () => Promise.resolve(reply()),
  );
  const baseEffects: ForegroundEffects = {
    ...fixture.effects,
    readEvidence: (reference) => Promise.resolve(evidence.get(reference)),
    inspectStore: emulator.inspectStore,
    lookupDecisions: () => Promise.resolve(['93.184.215.14']),
    sendDecisions,
  };

  // Phase 1: Force a pre-dispatch abort after reservation (76 -> 75) by
  // returning an empty credential so the command closes with debit = 0 and
  // abandon() refunds screeningQuota back to 76.
  await runForeground(input, {
    ...baseEffects,
    loadCredential: vi.fn(() => Promise.resolve('')),
  });
  expect(sendDecisions).not.toHaveBeenCalled();

  const afterZeroDebit = await readQuotaRemaining();
  expect(afterZeroDebit.remaining).toBe(initialRemaining);
  const ledgerAfterZeroDebit = await readLedgerRemaining();
  expect
    .soft(
      ledgerAfterZeroDebit,
      'owner ledger must stay synchronized with refunded screeningQuota (76)',
    )
    .toBe(initialRemaining);

  // Phase 2: The subsequent run must be admitted instead of withheld with
  // progress: 'unavailable'.
  const secondSessionId = randomUUID();
  evidence.set(activation.ownerApproval, {
    ...approval,
    sessionId: secondSessionId,
  });
  fixture.advance(1_000);
  const second = await runForeground(
    { ...input, sessionId: secondSessionId },
    {
      ...baseEffects,
      loadCredential: vi.fn(() => Promise.resolve(syntheticKey)),
    },
  );
  expect.soft(second.outcome).not.toBe('withheld');
  expect.soft(second.progress).not.toBe('unavailable');
  expect.soft(sendDecisions).toHaveBeenCalled();

  // Phase 3: Genuine quota rollback (raising remaining above the ledger value)
  // must still fail closed with diagnostics.reasonCode === 'ledger_mismatch'.
  const currentLedger = await readLedgerRemaining();
  const db = createFirestore(input.target);
  try {
    const quotaSnapshot = await db.collection('screeningQuota').get();
    const doc = quotaSnapshot.docs[0];
    if (!doc) {
      throw new Error('Expected screeningQuota document for rollback check');
    }
    const currentAllowance = rankingDecisionsAllowanceSchema.parse(
      doc.get('allowance'),
    );
    await doc.ref.update({
      allowance: {
        ...currentAllowance,
        meters: currentAllowance.meters.map((meter) =>
          meter.unit === 'requests'
            ? { ...meter, remaining: currentLedger + 1 }
            : meter,
        ),
      },
    });
  } finally {
    await db.terminate();
  }

  const thirdSessionId = randomUUID();
  evidence.set(activation.ownerApproval, {
    ...approval,
    sessionId: thirdSessionId,
  });
  fixture.advance(1_000);
  const tampered = await runForeground(
    { ...input, sessionId: thirdSessionId },
    {
      ...baseEffects,
      loadCredential: vi.fn(() => Promise.resolve(syntheticKey)),
    },
  );
  expect.soft(tampered.outcome).toBe('withheld');
  expect.soft(tampered.publication).toBe('withheld');
  expect.soft(tampered.progress).toBe('unavailable');
  const tamperedDiagnostics: unknown = Reflect.get(tampered, 'diagnostics');
  const parsedTamperedDiagnostics = z
    .object({ reasonCode: z.string() })
    .safeParse(tamperedDiagnostics);
  expect.soft(parsedTamperedDiagnostics.success).toBe(true);
  if (parsedTamperedDiagnostics.success) {
    expect
      .soft(parsedTamperedDiagnostics.data.reasonCode)
      .toBe('ledger_mismatch');
  }
});
