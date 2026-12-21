import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createFirestore } from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  exactPost,
  endpoint,
  meterBinding,
  openingAllowance,
  reply,
  utc,
} from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from '../screening/test-fixtures/source-ranking/emulator.ts';
import { observation } from '../screening/test-fixtures/source-ranking/records.ts';
import { foregroundFixture, vacancies } from './fixtures.ts';
import { runForeground } from './session.ts';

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
    expect(published.markdown.split(job.jobTitle)).toHaveLength(2);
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

it('exercises the owner activation branch through controlled effects', async () => {
  const { input, effects } = await foregroundFixture();
  const activation = {
    ownerApproval: 'synthetic-owner-approval',
    sourcePermission: 'synthetic-source-permission',
    providerTerms: 'synthetic-provider-terms',
    dataHandling: 'synthetic-data-handling',
    quotaContinuity: 'synthetic-quota-continuity',
    credentialReference: 'synthetic-credential-reference',
  };
  const startsAtMs = effects.utcNow() - 1_000;
  const expiresAtMs = effects.utcNow() + 780_000;
  const binding = {
    datasetId: input.datasetId,
    projectId: 'demo-job-scout-first-test',
    sessionId: input.sessionId,
    purpose: 'owner_first_test',
    startsAtMs,
    expiresAtMs,
  };
  const allowance = openingAllowance(1);
  const evidence = new Map<string, unknown>([
    [
      activation.ownerApproval,
      { ...binding, credentialReference: activation.credentialReference },
    ],
    [
      activation.sourcePermission,
      {
        ...binding,
        source: 'jobicy',
        revision: input.settings.policy?.revision,
        operations: ['collect', 'status', 'store', 'display', 'ai'],
      },
    ],
    [
      activation.providerTerms,
      { ...binding, ...meterBinding, tier: 'free', billingEnabled: false },
    ],
    [activation.dataHandling, { ...binding, ...meterBinding, allowed: true }],
    [
      activation.quotaContinuity,
      {
        ...binding,
        ...meterBinding,
        allowance: {
          ...allowance,
          nextEligibleAtMs: effects.utcNow(),
          meters: allowance.meters.map((meter) => ({
            ...meter,
            startsAtMs: meter.startsAtMs - utc + effects.utcNow(),
            endsAtMs: meter.endsAtMs - utc + effects.utcNow(),
          })),
        },
      },
    ],
  ]);
  const readEvidence = vi.fn((reference: string) =>
    Promise.resolve(evidence.get(reference)),
  );
  const target = { ...input.target, googleCloudProject: binding.projectId };
  const db = createFirestore(target);
  onTestFinished(() => db.terminate());
  const sendDecisions = vi.fn(
    async (request: { url: string; method: string; body: Uint8Array }) => {
      expect(request).toMatchObject({ url: endpoint, method: 'POST' });
      const wire = z.object({
        model: z.string(),
        questions: z.record(z.string(), z.unknown()),
      });
      const expected = wire.parse(JSON.parse(exactPost.toString('utf8')));
      const posted = wire.parse(
        JSON.parse(Buffer.from(request.body).toString('utf8')),
      );
      expect(posted).toMatchObject({
        model: expected.model,
        questions: expected.questions,
      });
      expect((await db.collection('screeningAttempts').get()).size).toBe(1);
      return reply();
    },
  );
  const lookupDecisions = vi.fn(() => Promise.resolve(['93.184.215.14']));
  const controlled = {
    ...effects,
    readEvidence,
    sendDecisions,
    lookupDecisions,
  };
  const privateInput = {
    ...input,
    activation,
    mode: 'owner_first_test',
    target,
    settings: {
      ...input.settings,
      policy: input.settings.policy
        ? { ...input.settings.policy, ai: 'allowed' as const }
        : null,
    },
  };
  await expect(
    runForeground(
      {
        ...privateInput,
        activation: { ...activation, ownerApproval: 'missing' },
      },
      controlled,
    ),
  ).resolves.toMatchObject({ outcome: 'refused' });
  expect(effects.dispatchSource).not.toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
  expect(sendDecisions).not.toHaveBeenCalled();
  const deniedUntilRestored = [
    [
      activation.providerTerms,
      {
        ...binding,
        ...meterBinding,
        providerProjectId: 'mismatched-project',
        tier: 'free',
        billingEnabled: false,
      },
    ],
    [
      activation.dataHandling,
      {
        ...binding,
        ...meterBinding,
        allowed: true,
        expiresAtMs: startsAtMs,
      },
    ],
    [activation.quotaContinuity, undefined],
  ] as const;
  for (const [reference, invalid] of deniedUntilRestored) {
    const original = evidence.get(reference);
    evidence.set(reference, invalid);
    await runForeground(privateInput, controlled);
    expect(effects.loadCredential).not.toHaveBeenCalled();
    expect(sendDecisions).not.toHaveBeenCalled();
    evidence.set(reference, original);
  }
  await expect(runForeground(privateInput, controlled)).resolves.toMatchObject({
    publication: 'published',
  });
  expect(sendDecisions).toHaveBeenCalledTimes(1);
  expect(effects.loadCredential).toHaveBeenCalledWith(
    activation.credentialReference,
  );
  const { markdown } = await readReport(input.privateRoot);
  expect(markdown).toMatch(/advisory/iu);
  expect(markdown).toMatch(/unqualified/iu);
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
