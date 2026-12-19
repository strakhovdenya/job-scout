import { randomUUID } from 'node:crypto';
import {
  ingestedVacancySchema,
  ingestionRunSchema,
  type VacancyObservation,
} from '@job-scout/core';
import {
  checkFirestoreConnectivity,
  createFirestore,
  createIngestionCommand,
  createIngestionRepository,
  createScreeningRepository,
  createSourceRankingRepository,
  resetEmulatorDatabase,
  type ScreeningTarget,
} from '@job-scout/firestore';
import { expect, onTestFinished } from 'vitest';
import {
  fixturePolicy,
  fixtureSettings,
} from '../../../ingestion/test-fixtures/jobicy-feed/settings.ts';
import { withRunFixture } from '../../../ingestion/test-fixtures/jobicy-run/fixture-runtime.ts';
import {
  runSourceRanking,
  type SourceRankingCommand,
} from '../../source-ranking.ts';
import { decisionsCapabilitySchema } from '../../ranking-evaluation-contracts.ts';
import {
  campaign,
  datasetId,
  example,
  limit,
  meterBinding,
  openingAllowance,
  scopeId,
  syntheticKey,
  utc,
  version,
} from '../ranking-decisions/campaign.ts';
import { decisionsHttps } from '../ranking-decisions/https.ts';
import { epoch, instant } from './records.ts';

export async function sourceFixture(
  slots: number,
  handle: Parameters<typeof decisionsHttps>[0],
) {
  const config = withRunFixture(process.env, (verified) => verified);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  await checkFirestoreConnectivity(db);
  await resetEmulatorDatabase(config);
  const server = await decisionsHttps(handle);
  let elapsed = 0;
  const controls = {
    now: () => elapsed,
    utcNow: () => epoch + elapsed,
    signal: new AbortController().signal,
  };
  const target: ScreeningTarget = {
    config,
    datasetId,
    role: 'fixtures',
    store: {
      processId: 'source-ranking-fixture',
      volumeId: 'source-ranking-fixture',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  };
  function openScreening() {
    const repository = createScreeningRepository(target, controls);
    onTestFinished(() => repository.dispose());
    return repository;
  }
  const ledger = openScreening();
  const opening = openingAllowance(slots);
  const allowanceShift = epoch - utc;
  expect(
    await ledger.recoverAllowance({
      schemaVersion: version,
      operationId: 'enroll-source-fixture',
      verify: () => Promise.resolve(true),
      meterBinding,
      allowance: {
        ...opening,
        nextEligibleAtMs: epoch,
        meters: opening.meters.map((meter) => ({
          ...meter,
          startsAtMs: meter.startsAtMs + allowanceShift,
          endsAtMs: meter.endsAtMs + allowanceShift,
        })),
      },
    }),
  ).toMatchObject({ kind: 'confirmed' });

  async function ingest(observations: readonly VacancyObservation[]) {
    const now = instant(elapsed);
    const id = randomUUID();
    const repository = createIngestionRepository(db, {
      now: () => now,
      elapsedMs: controls.now,
      createDatasetId: () => datasetId,
      command: createIngestionCommand(elapsed + 420_000, true),
    });
    const acquired = await repository.acquireLease(randomUUID());
    if (!acquired.ok) {
      throw new Error('Could not acquire the synthetic ingestion lease');
    }
    const { lease } = acquired;
    const { budgets, filters } = fixtureSettings;
    const {
      source: _source,
      attribution: _attribution,
      revision: policyRevision,
      ...policy
    } = fixturePolicy;
    const summary = {
      source: 'jobicy',
      effectiveSettings: {
        kind: 'fixture_ready',
        enabled: true,
        policyState: 'allowed',
        policyRevision,
        blockReason: null,
        snapshot: {
          budgets,
          filters,
          policy: {
            ...policy,
            references: policy.references.filter(
              (reference) => !/[?#]/u.test(reference),
            ),
          },
        },
      },
      collectionOutcome: 'not_applicable',
      statusOutcome: 'not_applicable',
      stopCodes: [],
      feedAttempts: 0,
      statusAttempts: 0,
      retryAttempts: 0,
      feedBytes: 0,
      statusBytes: 0,
      pendingStatusCount: 0,
      deferredFeedCount: 0,
      accountingIncomplete: false,
      pages: 0,
      recordsReturned: 0,
      validatedFeedObservations: 0,
      invalidItems: 0,
      repeatItems: 0,
      newRecords: 0,
      modifiedRecords: 0,
      unchangedRecords: 0,
      dateOnlyRecords: 0,
      duplicatePairs: 0,
      openChecks: 0,
      closedChecks: 0,
      unknownChecks: 0,
    };
    const run = ingestionRunSchema.parse({
      id,
      mode: 'offline',
      startedAt: now,
      endedAt: null,
      pilotId: null,
      slotId: null,
      result: 'running',
      sources: [summary],
    });
    try {
      expect(await repository.startRun(lease, run)).toMatchObject({
        kind: 'started',
      });
      if (observations.length > 0) {
        expect(
          await repository.commitObservations({
            lease,
            runId: id,
            source: 'jobicy',
            sequence: 0,
            observations: observations.map((item) => ({
              ...item,
              origin: { ...item.origin, runId: id },
              observedAt: now,
            })),
            fetchedDelta: {
              pages: 0,
              recordsReturned: 0,
              validatedFeedObservations: 0,
              invalidItems: 0,
              repeatItems: 0,
            },
          }),
        ).toMatchObject({ kind: 'committed' });
      }
      await repository.finishRun(lease, id, {
        kind: 'finish',
        sources: [
          {
            source: 'jobicy',
            collection: { outcome: 'success', errorClass: null },
            status: { outcome: 'not_applicable', errorClass: null },
            feedRemainder: 'known',
            stopCodes: ['exhausted'],
          },
        ],
      });
    } finally {
      await repository.releaseLease(lease);
    }
  }

  function source() {
    return createSourceRankingRepository(target, controls);
  }
  function access() {
    return {
      deadlineMs: elapsed + 420_000,
      remaining: { reads: 2_000, writes: 500, deletes: 100 },
    };
  }
  async function run(
    patch: Partial<SourceRankingCommand> = {},
    beforeAuthorization?: () => Promise<void>,
  ) {
    const repository = createScreeningRepository(target, controls);
    try {
      return await runSourceRanking(
        {
          ...access(),
          datasetId,
          profile: example.profile,
          logicalCommandId: 'source-worker-opportunity',
          collectionDeferred: true,
          itemLimit: 10,
          commandLimit: limit,
          continuation: null,
          ...patch,
        },
        {
          ...controls,
          source: source(),
          screening: {
            ...repository,
            async markDispatchAuthorized(input) {
              await beforeAuthorization?.();
              return repository.markDispatchAuthorized(input);
            },
          },
          capability: {
            ...decisionsCapabilitySchema.parse(
              campaign('source-worker').capability,
            ),
            role: 'fixtures',
            validFromMs: epoch - 1,
            expiresAtMs: epoch + 780_000,
          },
          loadCredential: () => Promise.resolve(syntheticKey),
          offlineTransport: server.transport,
          wait: (delayMs) => {
            elapsed += delayMs;
            return Promise.resolve();
          },
        },
      );
    } finally {
      await repository.dispose();
    }
  }
  return {
    db,
    server,
    ingest,
    source,
    access,
    run,
    balance: () => ledger.readAllowance(scopeId),
    advance(ms: number) {
      elapsed += ms;
    },
    async retained(recordId: string) {
      const {
        source: _source,
        dedupKey: _key,
        ...record
      } = (await db.doc('ingestionVacancies/' + recordId).get()).data() ?? {};
      return ingestedVacancySchema.parse(record);
    },
    attempts: () => db.collection('screeningAttempts').get(),
  };
}
