import { randomUUID } from 'node:crypto';
import { DocumentReference, type Transaction } from '@google-cloud/firestore';
import {
  ingestedVacancySchema,
  rankingAttemptSchema,
  statusApplicationSchema,
  vacancyObservationSchema,
  type VacancyObservation,
} from '@job-scout/core';
import { expect, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createIngestionRepository,
  createScreeningRepository,
  createSourceRankingRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningMutation,
  type ScreeningTarget,
  type SourceRankingAuthority,
  type SourceRankingRepository,
  type TransactionIo,
} from '../../../index.ts';
import { withFixtureTarget } from '../../../ingestion/test-fixtures/fixture-target.ts';
import {
  fixtureObservation,
  instant,
  noFetched,
  runSeed,
  successfulFinish,
} from '../../../ingestion/test-fixtures/run-documents.ts';
import {
  fixtureCommand,
  transactionFaults,
} from '../../../ingestion/test-fixtures/transaction-io.ts';
import {
  authorityStore,
  charge,
  commandLimit,
  datasetId,
  project,
} from './records.ts';

const startUtc = Date.parse(instant);
const scopeId = 'c-storage-fixture-scope';
const ledgerGeneration = 'c-storage-fixture-ledger';
const retentionMs = 72 * 3_600_000;

export function confirmed<T>(result: ScreeningMutation<T>): T {
  if (result.kind !== 'confirmed') {
    throw new Error(
      'Expected confirmed mutation, received ' + JSON.stringify(result),
    );
  }
  return result.value;
}

export async function storageFixture() {
  const config = withFixtureTarget(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  const verifier = createFirestore(config);
  onTestFinished(async () => {
    await Promise.all([db.terminate(), verifier.terminate()]);
  });
  const faults = transactionFaults(db);
  const transactions: { reads: string[]; writes: number; deletes: number }[] =
    [];
  const observedIo: TransactionIo = {
    readStep: (reference) => faults.seam.readStep(reference),
    runTransaction: (maxAttempts, run) =>
      faults.seam.runTransaction(maxAttempts, (transaction) => {
        const observed = { reads: [] as string[], writes: 0, deletes: 0 };
        transactions.push(observed);
        const traced = new Proxy(transaction, {
          get(target, property) {
            const method: unknown = Reflect.get(target, property);
            if (typeof method !== 'function') {
              return method;
            }
            return (...args: unknown[]): unknown => {
              if (property === 'get' || property === 'getAll') {
                for (const reference of args) {
                  if (reference instanceof DocumentReference) {
                    observed.reads.push(reference.path);
                  }
                }
              }
              if (
                property === 'set' ||
                property === 'update' ||
                property === 'create'
              ) {
                observed.writes += 1;
              }
              if (property === 'delete') {
                observed.deletes += 1;
              }
              return Reflect.apply(method, target, args);
            };
          },
        }) satisfies Transaction;
        return run(traced);
      }),
  };
  let elapsed = 0;
  const controls = {
    now: () => elapsed,
    utcNow: () => startUtc + elapsed,
    signal: new AbortController().signal,
  };
  const utc = () => new Date(controls.utcNow()).toISOString();
  const target: ScreeningTarget = {
    role: 'fixtures',
    datasetId,
    config,
    store: {
      processId: 'source-storage-process',
      volumeId: 'source-storage-volume',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  };
  const existing = createScreeningRepository(target, controls);
  onTestFinished(() => existing.dispose());
  confirmed(
    await existing.recoverAllowance({
      operationId: 'open-source-fixture-allowance',
      allowance: {
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: startUtc,
        meters: (
          [
            ['requests', commandLimit.requests],
            ['inputTokens', commandLimit.inputTokens],
            ['completionTokens', commandLimit.completionTokens],
            ['combinedTokens', commandLimit.combinedTokens],
          ] as const
        ).map(([unit, remaining]) => ({
          id: unit,
          unit,
          startsAtMs: startUtc - 1,
          endsAtMs: startUtc + 900_000,
          remaining,
        })),
      },
      verify: () => Promise.resolve(true),
    }),
  );
  const policy = {
    policyRevision: fixtureObservation().origin.policyRevision,
    maxRetainedRecords: 300,
    retentionMs,
    allowOfflineRanking: true,
  };

  function open(faulted = false) {
    const repository = createSourceRankingRepository(
      target,
      faulted ? { ...controls, io: observedIo } : controls,
      policy,
      authorityStore,
    );
    onTestFinished(() => repository.screening.dispose());
    return repository;
  }

  async function acquire(repository: SourceRankingRepository, key: string) {
    return confirmed(
      await repository.screening.acquire({
        operationId: 'acquire-' + key,
        logicalCommandId: 'command-' + key,
        ownerToken: 'owner-' + key,
        commandLimit,
      }),
    );
  }

  async function ingest(
    externalId = '17',
    title = 'Platform Engineer',
    fields: Partial<
      Pick<VacancyObservation, 'expiresAt' | 'sourceUpdatedAt'>
    > = {},
  ) {
    const runId = randomUUID();
    const repository = createIngestionRepository(db, {
      now: utc,
      elapsedMs: controls.now,
      command: fixtureCommand(elapsed + 420_000),
      createDatasetId: () => datasetId,
    });
    const acquired = await repository.acquireLease(randomUUID());
    if (!acquired.ok) {
      throw new Error('Expected fixture ingestion lease');
    }
    const { lease } = acquired;
    const original = fixtureObservation(runId, externalId);
    const observation = vacancyObservationSchema.parse({
      ...original,
      ...fields,
      observedAt: utc(),
      content: { ...original.content, title },
    });
    expect((await repository.startRun(lease, runSeed(runId, utc()))).kind).toBe(
      'started',
    );
    expect(
      (
        await repository.commitObservations({
          lease,
          runId,
          source: 'jobicy',
          sequence: 0,
          observations: [observation],
          fetchedDelta: noFetched,
        })
      ).kind,
    ).toBe('committed');
    await repository.finishRun(lease, runId, successfulFinish);
    await repository.releaseLease(lease);

    const source = verifier
      .collection('ingestionVacancies')
      .doc(observation.identity.recordId);
    const {
      source: sourceKey,
      dedupKey,
      ...row
    } = (await source.get()).data() ?? {};
    expect(sourceKey).toBe('jobicy');
    expect(typeof dedupKey).toBe('string');
    const record = ingestedVacancySchema.parse(row);
    expect(record.availability.reason).toBe('unchecked');
    expect(
      statusApplicationSchema.parse(
        (await verifier.doc('ingestionSources/jobicy').get()).get(
          'statusApplication',
        ),
      ),
    ).toEqual({ batch: null, recoveryRequired: false });
    const input = project(observation, record.revision);
    expect(input.identity.revision).toBe(record.revision);
    return { record, input, source };
  }

  async function apply(
    subject: Awaited<ReturnType<typeof ingest>>,
    state: SourceRankingAuthority['state'] = 'active',
  ) {
    elapsed += 1_000;
    const expected: SourceRankingAuthority = {
      member: {
        identity: subject.record.identity,
        revision: subject.record.revision,
        contentHash: subject.record.contentHash,
        provenance: subject.input.identity.provenance,
        policyRevision: subject.record.origin.policyRevision,
      },
      state,
      providerCheckedAt: new Date(controls.utcNow() - 100).toISOString(),
      receivedAt: utc(),
    };
    const reference = authorityStore.reference(
      verifier,
      subject.record.identity,
    );
    await reference.set(expected);
    expect(authorityStore.decode((await reference.get()).data())).toEqual(
      expected,
    );
    return expected;
  }

  async function startPendingStatus(
    subject: Awaited<ReturnType<typeof ingest>>,
  ) {
    const runId = randomUUID();
    const repository = createIngestionRepository(db, {
      now: utc,
      elapsedMs: controls.now,
      command: fixtureCommand(elapsed + 420_000),
      createDatasetId: () => datasetId,
    });
    const acquire = await repository.acquireLease(randomUUID());
    if (!acquire.ok) {
      throw new Error('Expected fixture status lease');
    }
    const { lease } = acquire;
    expect((await repository.startRun(lease, runSeed(runId, utc()))).kind).toBe(
      'started',
    );
    const batchId = { runId, source: 'jobicy', requestOrdinal: 0 } as const;
    const reserved = await repository.reserveAttempt(
      {
        ...batchId,
        lease,
        phase: 'status',
        sequence: 0,
        attemptNumber: 1,
        maxBodyBytes: 128,
        statusMemberCount: 1,
      },
      {
        lease,
        batchId,
        requestedRecordIds: [subject.record.identity.recordId],
      },
    );
    if (!reserved.ok) {
      throw new Error('Expected fixture status reservation');
    }
    expect(
      (
        await repository.commitAttemptReceipt({
          lease,
          attemptId: reserved.attemptId,
          sequence: 1,
          receipt: {
            outcome: 'json_body',
            failure: null,
            status: 200,
            bytesRead: 4,
            retryNotBefore: null,
          },
        })
      ).kind,
    ).toBe('committed');
    expect(
      statusApplicationSchema.parse(
        (await verifier.doc('ingestionSources/jobicy').get()).get(
          'statusApplication',
        ),
      ),
    ).toEqual({
      batch: { id: batchId, memberCount: 1, appliedCount: 0 },
      recoveryRequired: false,
    });
  }

  return {
    open,
    acquire,
    ingest,
    apply,
    startPendingStatus,
    faults,
    transactions,
    policy,
    verifier,
    scopeId,
    ledgerGeneration,
    charge,
    advance: (ms: number) => {
      elapsed += ms;
    },
    now: controls.now,
    utcNow: controls.utcNow,
    meter: () => existing.readAllowance(scopeId),
    attempt: async (id: string) =>
      rankingAttemptSchema.parse(
        (await verifier.collection('screeningAttempts').doc(id).get()).data(),
      ),
  };
}
