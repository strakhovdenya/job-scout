import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  canonicalIngestionJson,
  prepareRankingDecisionsInputV1,
  rankingDecisionsPins,
  rankingDecisionsReceiptSchema,
  rankingDecisionsSha256,
  rankingDecisionsVersion,
  rankingDecisionsWitness,
  reconstructRankingDecisionsRequestV1,
  vacancyObservationSchema,
  type IngestedVacancy,
  type ScreeningAllowance,
  type VacancyObservation,
} from '@job-scout/core';
import { expect, onTestFinished } from 'vitest';
import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionCommand,
  createIngestionRepository,
  createScreeningRepository,
  createSourceRankingRepository,
  resetEmulatorDatabase,
  type FixtureSourceAuthority,
  type ScreeningLease,
  type ScreeningMutation,
  type ScreeningTarget,
  type TransactionIo,
} from '../../../index.ts';
import { withFixtureTarget } from '../../../ingestion/test-fixtures/fixture-target.ts';
import {
  datasetId,
  fixtureObservation,
  instant,
  noFetched,
  runSeed,
  successfulFinish,
} from '../../../ingestion/test-fixtures/run-documents.ts';
import { transactionFaults } from '../../../ingestion/test-fixtures/transaction-io.ts';
import { readVacancy } from '../../../ingestion/vacancy-write.ts';

export const epoch = Date.parse(instant);
export const hour = 3_600_000;
const schemaVersion: typeof rankingDecisionsVersion = rankingDecisionsVersion;
const ledgerGeneration = 'source-ranking-generation';
const scopeId = 'source-ranking-scope';
const meterBinding = {
  providerProjectId: 'synthetic-unbilled-gemini-project',
  model: 'gemini-decision-2',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
} as const;
const commandLimit = {
  requests: 8,
  inputTokens: 550_000,
  completionTokens: 0,
  combinedTokens: 550_000,
};
const allowance: ScreeningAllowance = {
  scopeId,
  generation: ledgerGeneration,
  nextEligibleAtMs: epoch,
  meters: (
    [
      { id: 'rpm', unit: 'requests', remaining: 8 },
      { id: 'rpd', unit: 'requests', remaining: 8 },
      { id: 'tpm', unit: 'inputTokens', remaining: 550_000 },
      {
        id: 'local-grant',
        unit: 'combinedTokens',
        remaining: 550_000,
        localAuthorizationCeiling: 550_000,
        localAuthorizationId: 'synthetic-source-ranking-grant',
      },
    ] as const
  ).map((meter) => ({
    ...meter,
    startsAtMs: epoch - 1,
    endsAtMs: epoch + 4 * hour,
  })),
};
const example: unknown = JSON.parse(
  readFileSync(
    new URL(
      '../../../../../core/src/test-fixtures/ranking/example.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
if (!example || typeof example !== 'object' || !('profile' in example)) {
  throw new Error('Expected the historical synthetic ranking profile');
}
export const profile = candidateProfileSchema.parse(example.profile);

export function confirmed<T>(result: ScreeningMutation<T>): T {
  if (result.kind !== 'confirmed') {
    throw new Error('Expected a confirmed mutation: ' + JSON.stringify(result));
  }
  return result.value;
}

export function authority(record: IngestedVacancy, timeMs = epoch) {
  const timestamp = new Date(timeMs).toISOString();
  return {
    member: {
      datasetId,
      identity: record.identity,
      revision: record.revision,
      contentHash: record.contentHash,
      policyRevision: record.origin.policyRevision,
    },
    permission: 'controlled_offline',
    state: 'active',
    providerCheckedAt: timestamp,
    receivedAt: timestamp,
  } satisfies FixtureSourceAuthority;
}

export function prepare(retained: IngestedVacancy, profileInput = profile) {
  const {
    identity,
    origin,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    content,
  } = retained;
  const observation = vacancyObservationSchema.parse({
    identity,
    origin,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    diagnostics: [],
    content,
  });
  return prepareRankingDecisionsInputV1(profileInput, {
    datasetId,
    campaignId: 'fixture-jobicy-source-ranking',
    caseId: identity.recordId,
    revision: retained.revision,
    observation,
  });
}

export function work(
  record: IngestedVacancy,
  source = authority(record),
  profileInput = profile,
) {
  const projection = prepare(record, profileInput);
  if (projection.kind !== 'ok') {
    throw new Error(
      'Expected retained input to project: ' + JSON.stringify(projection),
    );
  }
  const { rankingInputText, spanMap, identity } = projection.value;
  const wire = reconstructRankingDecisionsRequestV1(rankingInputText, spanMap);
  if (wire === null) {
    throw new Error('Expected the projected Decisions request to reconstruct');
  }
  const request = rankingDecisionsWitness(wire, meterBinding);
  const analysis = {
    datasetId: identity.datasetId,
    campaignId: identity.campaignId,
    caseId: identity.caseId,
    revision: identity.revision,
    profile: identity.profile,
    provenance: identity.provenance,
    inputSha256: identity.inputSha256,
    spanMapSha256: identity.spanMapSha256,
    ...rankingDecisionsPins,
    ...meterBinding,
  };
  return {
    schemaVersion,
    identity: analysis,
    source,
    rankingInputText,
    spanMap,
    request,
    charge: wire.charge,
  };
}

export function registration(
  subject: ReturnType<typeof work>,
  lease: ScreeningLease,
  operationId: string,
) {
  const { schemaVersion, identity, rankingInputText, spanMap, source } =
    subject;
  return {
    schemaVersion,
    identity,
    rankingInputText,
    spanMap,
    source,
    lease,
    operationId,
  };
}

export function reservation(
  subject: ReturnType<typeof work>,
  lease: ScreeningLease,
  operationId: string,
) {
  const { schemaVersion, identity, source, request, charge } = subject;
  return {
    schemaVersion,
    participant: { identity, localId: 'p1' as const },
    source,
    meterBinding,
    scopeId,
    ledgerGeneration,
    request,
    charge,
    lease,
    operationId,
  };
}

export function settlement(
  attemptId: string,
  subject: ReturnType<typeof work>,
  lease: ScreeningLease,
  operationId: string,
) {
  const { schemaVersion, source, identity, request } = subject;
  const span = subject.spanMap[0];
  if (!span) {
    throw new Error('Expected the projected source excerpt');
  }
  return {
    schemaVersion,
    source,
    participant: { identity, localId: 'p1' as const },
    request,
    attemptId,
    lease,
    operationId,
    receipt: rankingDecisionsReceiptSchema.parse({
      delivery: 'responded',
      observedStart: true,
      completion: 'evidenced',
      envelope: 'attributable',
      disposition: 'completed',
      status: 200,
      terminal: 'verified',
      receiptDigest: rankingDecisionsSha256('controlled response ' + attemptId),
      metering: {
        kind: 'reliable',
        exact: {
          requests: 1,
          inputTokens: 871,
          completionTokens: 0,
          combinedTokens: 871,
        },
        lowerBound: {},
        unrepresentable: [],
      },
    }),
    observation: {
      expectedId: 'p1' as const,
      attributable: true,
      rawScore: 3.75,
      disposition: 'valid' as const,
      result: {
        id: 'p1' as const,
        rawScore: 3.75,
        priority: 75,
        technical: 'direct',
        eligibility: 'uncertain',
        reason: 'experience_gap',
        excerpt: { choice: 'sentence_1', span },
      },
    },
  };
}

export function bytes(value: unknown) {
  return Buffer.byteLength(canonicalIngestionJson(value));
}

export async function setup() {
  const config = withFixtureTarget(process.env, (verified) => verified);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  await checkFirestoreConnectivity(db);
  await resetEmulatorDatabase(config);
  const faults = transactionFaults(db);
  let elapsed = 0;
  const controls = {
    now: () => elapsed,
    utcNow: () => epoch + elapsed,
    signal: new AbortController().signal,
  };
  const target: ScreeningTarget = {
    config,
    role: 'fixtures',
    datasetId,
    store: {
      processId: 'isolated-source-ranking-fixture',
      volumeId: 'isolated-source-ranking-fixture',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  };
  function screening(io?: TransactionIo) {
    const repository = createScreeningRepository(
      target,
      io ? { ...controls, io } : controls,
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  function source(io?: TransactionIo) {
    return createSourceRankingRepository(
      target,
      io ? { ...controls, io } : controls,
    );
  }
  const ledger = screening();
  confirmed(
    await ledger.recoverAllowance({
      schemaVersion,
      operationId: 'enroll-source-fixture',
      allowance,
      meterBinding,
      verify: () => Promise.resolve(true),
    }),
  );
  async function ingest(
    externalId: string,
    patch: Partial<VacancyObservation['content']> = {},
    expiry: string | null = null,
  ) {
    const now = new Date(controls.utcNow()).toISOString();
    const runId = randomUUID();
    const repo = createIngestionRepository(db, {
      now: () => now,
      elapsedMs: controls.now,
      createDatasetId: () => datasetId,
      command: createIngestionCommand(elapsed + 420_000, true),
    });
    const acquired = await repo.acquireLease(randomUUID());
    if (!acquired.ok) {
      throw new Error('Expected the fixture ingestion lease');
    }
    const { lease } = acquired;
    const run = runSeed(runId, now);
    const base = fixtureObservation(runId, externalId);
    const observation = vacancyObservationSchema.parse({
      ...base,
      observedAt: now,
      sourceUpdatedAt: now,
      expiresAt: expiry,
      content: { ...base.content, ...patch },
    });
    try {
      expect(await repo.startRun(lease, run)).toMatchObject({
        kind: 'started',
      });
      expect(
        await repo.commitObservations({
          lease,
          runId,
          source: 'jobicy',
          sequence: 0,
          observations: [observation],
          fetchedDelta: noFetched,
        }),
      ).toMatchObject({ kind: 'committed' });
      await repo.finishRun(lease, runId, successfulFinish);
    } finally {
      await repo.releaseLease(lease);
    }
    const ref = db.doc('ingestionVacancies/' + observation.identity.recordId);
    const record = readVacancy(await ref.get());
    if (record === null) {
      throw new Error('Expected the vacancy admitted by ingestion');
    }
    return { ref, record, evidence: authority(record, controls.utcNow()) };
  }
  function access() {
    return {
      deadlineMs: elapsed + 420_000,
      remaining: { reads: 2_000, writes: 500, deletes: 100 },
    };
  }
  return {
    db,
    faults,
    screening,
    source,
    ingest,
    access,
    balance: () => ledger.readAllowance(scopeId),
    advance(ms: number) {
      elapsed += ms;
    },
    async acquire(repo: ReturnType<typeof screening>, name: string) {
      return confirmed(
        await repo.acquire({
          operationId: 'acquire-' + name,
          ownerToken: 'owner-' + name,
          logicalCommandId: name,
          commandLimit,
        }),
      );
    },
  };
}
