import { randomUUID } from 'node:crypto';
import {
  deriveRecordId,
  ingestedVacancySchema,
  rankingAttemptSchema,
  sourceIdentitySchema,
  type IngestedVacancy,
  type ScreeningAllowance,
} from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createIngestionCommand,
  createIngestionRepository,
  createScreeningRepository,
  createSourceRankingRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningTarget,
  type SourceRankingAuthorityStore,
} from '@job-scout/firestore';
import { expect, onTestFinished } from 'vitest';
import { z } from 'zod';
import { resolveSourceSettings } from '../../../ingestion/config.ts';
import { runIngestionPass } from '../../../ingestion/run.ts';
import {
  fixturePageAttempt,
  recordFixtureCli,
} from '../../../ingestion/test-fixtures/jobicy-feed/cli.ts';
import {
  feedEnvelope,
  type fixtureVacancy,
} from '../../../ingestion/test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  policyRevision,
} from '../../../ingestion/test-fixtures/jobicy-feed/settings.ts';
import { withRunFixture } from '../../../ingestion/test-fixtures/jobicy-run/fixture-runtime.ts';
import type {
  SourceRankingCommand,
  SourceRankingEffects,
} from '../../source-ranking.ts';
import { workerGroqListener } from '../b1/groq-listener.ts';
import { syntheticCredential } from '../ranking/evaluation.ts';
import {
  applied,
  datasetId,
  instant,
  policy,
  profile,
  storage,
} from './records.ts';

const authorityShape = z.strictObject({
  member: z.strictObject({
    identity: sourceIdentitySchema,
    revision: z.int().positive(),
    contentHash: z.hash('sha256'),
    provenance: z.hash('sha256'),
    policyRevision: z.string(),
  }),
  state: z.enum(['active', 'pending', 'unavailable']),
  providerCheckedAt: z.iso.datetime(),
  receivedAt: z.iso.datetime(),
});
const authorityStore: SourceRankingAuthorityStore = {
  reference: (db, identity) =>
    db.collection('sourceRankingFixtureAuthority').doc(identity.recordId),
  decode: (value) => authorityShape.parse(value),
};
const openingUtc = Date.parse(observedAt);
const scopeId = 'c-worker-fixture-scope';
const ledgerGeneration = 'c-worker-fixture-ledger';
const remaining = {
  requests: 4,
  inputTokens: 28_000,
  completionTokens: 4_800,
  combinedTokens: 32_800,
};

function allowance(requests: number): ScreeningAllowance {
  const amounts = [
    { id: 'requests', unit: 'requests', remaining: requests },
    { id: 'input', unit: 'inputTokens', remaining: remaining.inputTokens },
    {
      id: 'output',
      unit: 'completionTokens',
      remaining: remaining.completionTokens,
    },
    {
      id: 'combined',
      unit: 'combinedTokens',
      remaining: remaining.combinedTokens,
    },
  ] as const;
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: openingUtc,
    meters: amounts.map((meter) => ({
      ...meter,
      startsAtMs: openingUtc - 1,
      endsAtMs: openingUtc + 900_000,
    })),
  };
}

export async function workerFixture(
  handle: Parameters<typeof workerGroqListener>[0],
  requests = 4,
) {
  const config = withRunFixture(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  const verifier = createFirestore(config);
  onTestFinished(async () => {
    await Promise.all([db.terminate(), verifier.terminate()]);
  });
  let elapsed = 0;
  const signal = new AbortController().signal;
  const controls = {
    now: () => elapsed,
    utcNow: () => openingUtc + elapsed,
    signal,
  };
  const server = await workerGroqListener(handle, () => undefined);
  const sourcePolicy = {
    ...policy,
    policyRevision,
  };
  function target(
    continuity: ScreeningTarget['store']['continuity'],
  ): ScreeningTarget {
    return {
      role: 'fixtures',
      datasetId,
      config,
      store: {
        processId: 'source-worker-fixture',
        volumeId: 'source-worker-fixture',
        hubUrl: 'http://127.0.0.1:4400',
        continuity,
      },
    };
  }
  const screening = createScreeningRepository(target('current'), controls);
  onTestFinished(() => screening.dispose());
  const opened = await screening.recoverAllowance({
    operationId: 'source-worker-allowance-opening',
    allowance: allowance(requests),
    verify: () => Promise.resolve(true),
  });
  expect(opened.kind).toBe('confirmed');

  async function ingest(job: typeof fixtureVacancy) {
    const resources = createIngestionCommand(elapsed + 420_000, true);
    const now = () => instant(controls.utcNow());
    const effects = recordFixtureCli({
      results: [fixturePageAttempt(feedEnvelope([job]))],
    });
    const repository = createIngestionRepository(db, {
      now,
      elapsedMs: controls.now,
      command: resources,
      createDatasetId: () => datasetId,
    });
    const result = await runIngestionPass(
      {
        mode: 'offline',
        target: {
          environment: 'test',
          emulatorHost: '127.0.0.1:8080',
          projectId: 'demo-job-scout-test',
        },
        signal,
        settings: resolveSourceSettings({
          runtime: config,
          source: 'jobicy',
          settings: fixtureSettings,
          now: now(),
        }),
      },
      {
        repository,
        command: resources,
        now,
        elapsedMs: controls.now,
        createRunId: randomUUID,
        attempt: effects.attempt,
        sleep: (delay) => {
          elapsed += delay;
          return Promise.resolve();
        },
        jitterMs: () => 0,
        runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
      },
    );
    expect(result.kind).toBe('completed');
    expect(effects.start).toHaveBeenCalledTimes(1);
    const id = deriveRecordId('jobicy', String(job.id));
    const row = (
      await verifier.collection('ingestionVacancies').doc(id).get()
    ).data();
    const { source, dedupKey, ...body } = row ?? {};
    expect(source).toBe('jobicy');
    expect(typeof dedupKey).toBe('string');
    const record = ingestedVacancySchema.parse(body);
    expect(record.availability.reason).toBe('unchecked');
    return record;
  }

  async function activate(record: IngestedVacancy) {
    elapsed += 1_000;
    const evidence = applied(
      record,
      controls.utcNow() - 100,
      controls.utcNow(),
    );
    await authorityStore.reference(verifier, record.identity).set(evidence);
    return evidence;
  }

  function open(
    logicalCommandId: string,
    continuity: ScreeningTarget['store']['continuity'] = 'current',
  ) {
    const repository = createSourceRankingRepository(
      target(continuity),
      controls,
      sourcePolicy,
      authorityStore,
    );
    onTestFinished(() => repository.screening.dispose());
    const command: SourceRankingCommand = {
      datasetId,
      sessionId: 'source-worker-session',
      logicalCommandId,
      scopeId,
      ledgerGeneration,
      profile,
      maxInputTokens: 7_000,
      limit: 1,
      remaining,
      storage,
      deadlineMs: elapsed + 30_000,
      continuation: null,
    };
    const effects: SourceRankingEffects = {
      ...controls,
      repository,
      offlineTransport: server.transport,
      loadCredential: () => Promise.resolve(syntheticCredential),
      wait: (delay: number) => {
        elapsed += delay;
        return Promise.resolve();
      },
    };
    return { command, effects };
  }

  return {
    ingest,
    activate,
    open,
    server,
    advance: (ms: number) => {
      elapsed += ms;
    },
    allowance: () => screening.readAllowance(scopeId),
    attempts: async () => {
      const rows = await verifier.collection('screeningAttempts').get();
      return rows.docs.map((row) => rankingAttemptSchema.parse(row.data()));
    },
    work: (id: string) => verifier.collection('screeningWork').doc(id).get(),
  };
}
