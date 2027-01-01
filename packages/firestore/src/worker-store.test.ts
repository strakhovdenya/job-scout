import type { Firestore } from '@google-cloud/firestore';
import {
  deriveDedupFingerprint,
  deriveDuplicateKey,
  deriveRecordId,
  hashIngestionJson,
  projectSignificantContent,
  type IngestedVacancy,
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import { listActiveDatasetCandidates } from './worker-store.ts';

const DATASET_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-30T15:00:00.000Z';

function makeSnapshot(id: string, data: Record<string, unknown> | null) {
  return {
    id,
    exists: data !== null,
    data: () => data ?? undefined,
  };
}

function makeGreenhouseStoredVacancy(): IngestedVacancy & {
  source: 'greenhouse';
  dedupKey: string;
} {
  const externalId = 'acmecloud:10042';
  const recordId = deriveRecordId('greenhouse', externalId);
  const content: IngestedVacancy['content'] = {
    title: 'Senior TypeScript Engineer',
    employerName: 'Acme Cloud',
    sourceEmployerKey: 'acmecloud',
    description: {
      coverage: 'full_as_supplied',
      format: 'text',
      original: 'Build distributed services.',
      text: 'Build distributed services.',
    },
    locationText: 'Berlin, Germany',
    workLocation: { kind: 'wording', text: 'Berlin, Germany' },
    timezones: { kind: 'unknown' },
    employerCountry: { kind: 'unknown' },
    postingLanguage: { kind: 'stated', code: 'en', field: 'language' },
    requiredLanguages: { kind: 'unknown' },
    contractualEligibility: { kind: 'unknown' },
    employmentTypes: null,
    seniority: null,
    application: {
      destination: {
        kind: 'employer_ats',
        url: 'https://boards.greenhouse.io/acmecloud/jobs/10042',
      },
      applicationEmail: null,
      generalContactEmail: null,
    },
  };
  const dedupKey = deriveDuplicateKey(content);
  const identity = { source: 'greenhouse' as const, externalId, recordId };
  return {
    source: 'greenhouse',
    dedupKey,
    identity,
    origin: {
      sourceName: 'Greenhouse',
      listingUrl: 'https://boards.greenhouse.io/acmecloud/jobs/10042',
      attributionUrl: 'https://boards.greenhouse.io/',
      policyRevision: 'greenhouse-test-v1',
      runId: RUN_ID,
    },
    observedAt: NOW,
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    firstRunId: RUN_ID,
    lastRunId: RUN_ID,
    firstPublishedAt: null,
    firstSourceUpdatedAt: null,
    firstDedupKey: dedupKey,
    firstDedupFingerprint: deriveDedupFingerprint({
      identity,
      content,
      revision: 1,
      review: null,
    }),
    lastSourceDateChangeAt: null,
    revision: 1,
    contentHash: hashIngestionJson(projectSignificantContent(content)),
    changedAt: null,
    changeFields: [],
    availability: {
      state: 'unknown',
      reason: 'unchecked',
      checkedAt: null,
      providerCheckedAt: null,
    },
    lastStatusAttemptAt: null,
    statusPendingReason: null,
    deleteAt: '2027-01-06T15:00:00.000Z',
    duplicate: null,
    review: null,
    noveltyEvidence: { pair: null, bucketPending: false },
    publishedAt: null,
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content,
  };
}

describe('listActiveDatasetCandidates', () => {
  it('loads greenhouse source health and returns active greenhouse candidates with default limit 2800', async () => {
    const greenhouseVacancy = makeGreenhouseStoredVacancy();
    let observedLimit: number | null = null;
    const requestedSourceIds: string[] = [];

    const controlData = {
      datasetId: DATASET_ID,
      generation: 0,
      lease: null,
      activeRunId: null,
      firstAdmittedRunId: RUN_ID,
      pilotFingerprint: null,
      admittedSlotMask: 0,
      cleanup: { kind: 'clear' },
      retainedCounts: { jobicy: 0, himalayas: 0, greenhouse: 1 },
      deletionGaps: { jobicy: false, himalayas: false, greenhouse: false },
    };

    const greenhouseHealth = {
      source: 'greenhouse',
      retainedCount: 1,
      lastPolicyFingerprint: '0'.repeat(64),
      blockedReason: null,
      suspensionReason: null,
      retryReceiptUncertain: null,
      consecutiveOperationalFailures: 0,
      statusApplication: { batch: null, recoveryRequired: false },
      collection: {
        lastAttemptAt: NOW,
        lastSuccessAt: NOW,
        lastUsefulPartialAt: null,
        lastErrorClass: null,
        consecutiveFailures: 0,
        retryNotBefore: null,
      },
      status: {
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastUsefulPartialAt: null,
        lastErrorClass: null,
        consecutiveFailures: 0,
        retryNotBefore: null,
      },
    };

    const fakeDb = {
      doc(path: string) {
        if (path === 'ingestionControl/worker') {
          return {
            get: () => Promise.resolve(makeSnapshot('worker', controlData)),
          };
        }
        return { get: () => Promise.resolve(makeSnapshot(path, null)) };
      },
      collection(name: string) {
        if (name === 'ingestionControl') {
          return {
            doc: () => ({
              get: () => Promise.resolve(makeSnapshot('worker', controlData)),
            }),
          };
        }
        if (name === 'ingestionSources') {
          return {
            doc: (id: string) => ({ id, collection: name }),
          };
        }
        if (name === 'ingestionVacancies') {
          return {
            orderBy: () => ({
              limit: (value: number) => {
                observedLimit = value;
                return {
                  get: () =>
                    Promise.resolve({
                      docs: [
                        makeSnapshot(
                          greenhouseVacancy.identity.recordId,
                          greenhouseVacancy as unknown as Record<
                            string,
                            unknown
                          >,
                        ),
                      ],
                    }),
                };
              },
            }),
          };
        }
        return { doc: (id: string) => ({ id, collection: name }) };
      },
      getAll(...refs: { id: string }[]) {
        for (const ref of refs) {
          requestedSourceIds.push(ref.id);
        }
        return Promise.resolve(
          refs.map((ref) =>
            makeSnapshot(
              ref.id,
              ref.id === 'greenhouse' ? greenhouseHealth : null,
            ),
          ),
        );
      },
    } as unknown as Firestore;

    const candidates = await listActiveDatasetCandidates(fakeDb, DATASET_ID);

    expect(requestedSourceIds).toEqual([
      'jobicy',
      'himalayas',
      'greenhouse',
      'ashby',
      'lever',
    ]);
    expect(observedLimit).toBe(2_800);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.vacancy.identity.source).toBe('greenhouse');
    expect(candidates[0]?.health.source).toBe('greenhouse');
  });
});
