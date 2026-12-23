import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { rankingDecisionsAllowanceSchema } from '@job-scout/core';
import { createFirestore } from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  endpoint,
  exactPost,
  meterBinding,
  openingAllowance,
  reply,
  scopeId,
  syntheticKey,
} from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { foregroundFixture, vacancies } from './fixtures.ts';
import { persistentFixture } from './persistent-fixture.ts';
import {
  runForeground,
  type ForegroundEffects,
  type ForegroundInput,
} from './session.ts';

const dayMs = 86_400_000;
const attemptRecord = z.looseObject({
  state: z.enum(['reserved', 'authorized', 'settled']),
  charge: z.looseObject({ requests: z.number(), combinedTokens: z.number() }),
});
const wire = z.object({
  model: z.string(),
  input: z.string(),
  questions: z.record(z.string(), z.unknown()),
});

it('authorizes private Decisions work without Q and preserves debits through two clean daily restarts', async () => {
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
  const opening = openingAllowance(2);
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
  const permission = {
    ...bounds,
    source: 'jobicy',
    revision: input.settings.policy?.revision,
    operations: ['collect', 'status', 'store', 'display', 'ai'],
  };
  const terms = {
    ...bounds,
    ...meterBinding,
    tier: 'free',
    billingEnabled: false,
  };
  const quota = {
    ...bounds,
    ...meterBinding,
    allowance,
    inputHeadroom: { unit: 'utf8_bytes_with_framing', framingTokens: 762 },
  };
  const evidence = new Map<string, unknown>([
    [activation.ownerApproval, approval],
    [activation.sourcePermission, permission],
    [activation.providerTerms, terms],
    [activation.dataHandling, { ...bounds, ...meterBinding, allowed: true }],
    [activation.quotaContinuity, quota],
  ]);
  const readEvidence = (reference: string) =>
    Promise.resolve(evidence.get(reference));
  async function durableView() {
    const db = createFirestore(input.target);
    try {
      const [attempts, meters, vacancies] = await Promise.all([
        db.collection('screeningAttempts').get(),
        db.collection('screeningQuota').get(),
        db.collection('ingestionVacancies').get(),
      ]);
      return {
        attempts: attempts.docs.map((row) => attemptRecord.parse(row.data())),
        meters: meters.docs.map((row) =>
          rankingDecisionsAllowanceSchema.parse(row.get('allowance')),
        ),
        records: vacancies.docs.map((row) => row.data()),
      };
    } finally {
      await db.terminate();
    }
  }
  const sendDecisions = vi.fn<NonNullable<ForegroundEffects['sendDecisions']>>(
    async (request) => {
      expect(request).toMatchObject({
        url: endpoint,
        address: '93.184.215.14',
        method: 'POST',
      });
      const payload = wire.parse(
        JSON.parse(Buffer.from(request.body).toString('utf8')),
      );
      expect(payload.model).toBe(meterBinding.model);
      expect(payload.input).toContain('Synthetic vacancy');
      const expected = wire.parse(JSON.parse(exactPost.toString('utf8')));
      expect(Object.keys(payload.questions).sort()).toEqual(
        Object.keys(expected.questions).sort(),
      );
      const atSend = await durableView();
      const authorized = atSend.attempts.filter(
        (attempt) => attempt.state === 'authorized',
      );
      expect(authorized).toHaveLength(1);
      expect(authorized[0]?.charge.requests).toBe(1);
      expect(authorized[0]?.charge.combinedTokens).toBeGreaterThanOrEqual(
        request.body.byteLength,
      );
      expect(atSend.meters.map((row) => row.scopeId)).toEqual([scopeId]);
      expect(
        atSend.meters[0]?.meters.find((meter) => meter.unit === 'requests')
          ?.remaining,
      ).toBe(2 - atSend.attempts.length);
      if (atSend.attempts.length === 2) {
        fixture.controller.abort();
        throw new Error('Synthetic loss after possible physical start');
      }
      return reply();
    },
  );
  const loadCredential = vi.fn(async () => {
    const { attempts, meters } = await durableView();
    expect(
      attempts.some((attempt) =>
        ['reserved', 'authorized'].includes(attempt.state),
      ),
    ).toBe(true);
    expect(meters).toHaveLength(1);
    return syntheticKey;
  });
  const controlled = {
    ...fixture.effects,
    loadCredential,
    readEvidence,
    inspectStore: emulator.inspectStore,
    lookupDecisions: () => Promise.resolve(['93.184.215.14']),
    sendDecisions,
  };

  const empty = await durableView();
  expect(empty).toEqual({ attempts: [], meters: [], records: [] });
  for (const [reference, invalid] of [
    [activation.ownerApproval, undefined],
    [activation.ownerApproval, { ...approval, volumeId: 'foreign-volume' }],
    [activation.sourcePermission, { ...permission, operations: ['store'] }],
  ] as const) {
    const original = evidence.get(reference);
    evidence.set(reference, invalid);
    await expect(runForeground(input, controlled)).resolves.toMatchObject({
      outcome: 'refused',
    });
    expect(fixture.effects.dispatchSource).not.toHaveBeenCalled();
    expect(sendDecisions).not.toHaveBeenCalled();
    evidence.set(reference, original);
  }
  for (const [reference, invalid] of [
    [activation.providerTerms, { ...terms, billingEnabled: true }],
    [activation.dataHandling, undefined],
    [activation.quotaContinuity, { ...quota, volumeId: 'foreign-volume' }],
    [
      activation.ownerApproval,
      { ...approval, credentialReference: 'wrong-reference' },
    ],
  ] as const) {
    const original = evidence.get(reference);
    evidence.set(reference, invalid);
    await runForeground(input, controlled);
    expect(loadCredential).not.toHaveBeenCalled();
    expect(sendDecisions).not.toHaveBeenCalled();
    expect((await durableView()).attempts).toEqual([]);
    evidence.set(reference, original);
  }
  const checkpointPath = join(
    dirname(input.profilePath),
    'old-checkpoint.json',
  );
  await writeFile(
    checkpointPath,
    JSON.stringify({ ...bounds, allowance, createdAtMs: firstUtc }),
  );
  await expect(runForeground(input, controlled)).resolves.toMatchObject({
    outcome: 'interrupted',
  });
  expect(sendDecisions).toHaveBeenCalledTimes(2);
  expect(loadCredential).toHaveBeenCalledWith(activation.credentialReference);
  const interrupted = await durableView();
  expect(interrupted.records).toHaveLength(2);
  expect(interrupted.attempts).toHaveLength(2);
  expect(
    interrupted.meters[0]?.meters.find((meter) => meter.unit === 'requests')
      ?.remaining,
  ).toBe(0);

  for (let day = 1; day <= 2; day++) {
    fixture.advance(dayMs);
    const beforeRestart = await durableView();
    const current = await emulator.restart();
    expect(current.volumeId).toBe(emulator.store.volumeId);
    expect(await durableView()).toEqual(beforeRestart);
    const restartedAt = fixture.effects.now();
    const resumed = {
      ...controlled,
      signal: new AbortController().signal,
      now: () => fixture.effects.now() - restartedAt,
    };
    const result = await runForeground(input, resumed);
    expect(['published', 'reconciled']).toContain(result.publication);
    expect(result.coverage.newlyRanked).toBe(0);
    expect((await durableView()).meters).toEqual(interrupted.meters);
    expect(sendDecisions).toHaveBeenCalledTimes(2);
  }

  const reports = (await readdir(input.privateRoot)).filter((name) =>
    name.endsWith('.md'),
  );
  expect(reports).toHaveLength(1);
  for (const name of reports) {
    const report = await readFile(join(input.privateRoot, name), 'utf8');
    expect(report).toMatch(/advisory/iu);
    expect(report).toMatch(/unqualified/iu);
  }
  const last = await durableView();
  const unsafeCheckpoint = {
    ...input,
    sessionId: randomUUID(),
    store: {
      hubUrl: emulator.store.hubUrl,
      storageRoot: emulator.store.storageRoot,
      checkpointPath,
    },
  };
  evidence.set(activation.ownerApproval, {
    ...approval,
    sessionId: unsafeCheckpoint.sessionId,
  });
  await expect(
    runForeground(unsafeCheckpoint, {
      ...controlled,
      signal: new AbortController().signal,
    }),
  ).resolves.toMatchObject({
    publication: 'withheld',
    progress: 'unavailable',
  });
  expect(sendDecisions).toHaveBeenCalledTimes(2);
  expect((await durableView()).meters).toEqual(last.meters);
  expect(
    (await readdir(input.privateRoot)).filter((name) => name.endsWith('.md')),
  ).toEqual(reports);

  fixture.advance(dayMs + 1_000);
  const expired = { ...input, sessionId: randomUUID(), collectionOnly: true };
  evidence.set(activation.ownerApproval, {
    ...approval,
    sessionId: expired.sessionId,
  });
  const remove = vi.fn(() =>
    Promise.reject(new Error('Synthetic required cleanup failure')),
  );
  const afterExpiry = { ...controlled, signal: new AbortController().signal };
  await expect(
    runForeground(expired, { ...afterExpiry, reportFiles: { remove } }),
  ).resolves.toMatchObject({ publication: 'withheld' });
  expect(remove).toHaveBeenCalled();
  await runForeground(expired, afterExpiry);
  await emulator.restart();
  const cleaned = await durableView();
  expect(cleaned.records).toEqual([]);
  expect(cleaned.meters).toEqual(last.meters);
  expect(sendDecisions).toHaveBeenCalledTimes(2);
  for (const name of reports) {
    await expect(
      readFile(join(input.privateRoot, name), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  }
}, 420_000);
