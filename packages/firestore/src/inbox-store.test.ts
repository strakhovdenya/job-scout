import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FieldPath, type Firestore } from '@google-cloud/firestore';
import {
  candidateProfileSchema,
  deriveDuplicateKey,
  deriveRecordId,
  hashIngestionJson,
  prepareRankingDecisionsInputV1,
  projectSignificantContent,
  rankingDecisionsEndpoint,
  rankingDecisionsModel,
  rankingDecisionsPins,
  rankingDecisionsVersion,
  readRankingDecisionsProjection,
  sourceRankingCampaign,
  sourceRankingMember,
  sourceRankingObservation,
  storeSpans,
  type CandidateProfileV1,
  type IngestedVacancy,
  type RankingDecisionsResult,
  type SourceKey,
  type WorkerRunSummary,
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import { directRankDocId, readInboxSnapshot } from './index.ts';

const DATASET_ID = '3173e788-c529-4027-84c6-b3957b8651fb';
const RUN_ID_OLDER = '11111111-1111-4111-8111-111111111111';
const RUN_ID_LATEST = '22222222-2222-4222-8222-222222222222';
const OBSERVED_AT = '2026-12-28T10:00:00.000Z';
const DELETE_AT = '2027-01-04T10:00:00.000Z';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function loadSyntheticProfile(): CandidateProfileV1 {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL(
        '../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  if (typeof raw !== 'object' || raw === null || !('profile' in raw)) {
    throw new Error('Expected profile field in ranking example fixture');
  }
  return candidateProfileSchema.parse(raw.profile);
}

const SYNTHETIC_PROFILE = loadSyntheticProfile();

interface RecordedQuery {
  readonly collection: string;
  readonly orderByFields: readonly string[];
  readonly whereFields: readonly string[];
  readonly limit: number | null;
}

interface FakeDocSnapshot {
  readonly id: string;
  readonly exists: boolean;
  data(): Record<string, unknown> | undefined;
}

function fieldName(field: string | FieldPath): string {
  if (typeof field === 'string') {
    return field;
  }
  if (field.isEqual(FieldPath.documentId())) {
    return '__name__';
  }
  return JSON.stringify(field);
}

function readFieldValue(
  doc: { readonly id: string; readonly data: Record<string, unknown> },
  field: string,
): unknown {
  if (field === '__name__') {
    return doc.id;
  }
  return doc.data[field];
}

function toComparableText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

function compareValues(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  const leftText = toComparableText(left);
  const rightText = toComparableText(right);
  if (leftText < rightText) {
    return -1;
  }
  if (leftText > rightText) {
    return 1;
  }
  return 0;
}

class InMemoryFirestoreDouble {
  private readonly store = new Map<
    string,
    Map<string, Record<string, unknown>>
  >();
  readonly queries: RecordedQuery[] = [];

  setDoc(
    collectionName: string,
    docId: string,
    data: Record<string, unknown>,
  ): void {
    let col = this.store.get(collectionName);
    if (col === undefined) {
      col = new Map<string, Record<string, unknown>>();
      this.store.set(collectionName, col);
    }
    col.set(docId, structuredClone(data));
  }

  asFirestore(): Firestore {
    const getCollectionDocs = (name: string) => {
      const col = this.store.get(name);
      if (col === undefined) {
        return [];
      }
      return [...col.entries()].map(([id, data]) => ({
        id,
        data: structuredClone(data),
      }));
    };

    const makeSnapshot = (
      collectionName: string,
      docId: string,
    ): FakeDocSnapshot => {
      const raw = this.store.get(collectionName)?.get(docId);
      if (raw === undefined) {
        return {
          id: docId,
          exists: false,
          data: () => undefined,
        };
      }
      const cloned = structuredClone(raw);
      return {
        id: docId,
        exists: true,
        data: () => cloned,
      };
    };

    const buildQuery = (
      collectionName: string,
      orderByList: readonly {
        readonly field: string;
        readonly direction: 'asc' | 'desc';
      }[],
      whereList: readonly {
        readonly field: string;
        readonly op: string;
        readonly value: unknown;
      }[],
      limitValue: number | null,
    ) => {
      const queryObj = {
        orderBy(field: string | FieldPath, direction: 'asc' | 'desc' = 'asc') {
          const nextField = fieldName(field);
          const nextOrderBy = [...orderByList, { field: nextField, direction }];
          if (nextOrderBy.length > 1) {
            throw new Error(
              `Composite index prohibited (INV-1): multiple orderBy on ${collectionName}`,
            );
          }
          const hasDifferentWhere = whereList.some(
            (clause) => clause.field !== nextField,
          );
          if (hasDifferentWhere) {
            throw new Error(
              `Composite index prohibited (INV-1): where + orderBy mismatch on ${collectionName}`,
            );
          }
          return buildQuery(collectionName, nextOrderBy, whereList, limitValue);
        },
        where(field: string | FieldPath, op: string, value: unknown) {
          const nextField = fieldName(field);
          const nextWhere = [...whereList, { field: nextField, op, value }];
          const hasDifferentOrder = orderByList.some(
            (clause) => clause.field !== nextField,
          );
          if (hasDifferentOrder) {
            throw new Error(
              `Composite index prohibited (INV-1): where + orderBy mismatch on ${collectionName}`,
            );
          }
          return buildQuery(collectionName, orderByList, nextWhere, limitValue);
        },
        limit(count: number) {
          if (!Number.isInteger(count) || count <= 0) {
            throw new Error(`Invalid query limit: ${count}`);
          }
          return buildQuery(collectionName, orderByList, whereList, count);
        },
        get: () => {
          this.queries.push({
            collection: collectionName,
            orderByFields: orderByList.map((entry) => entry.field),
            whereFields: whereList.map((entry) => entry.field),
            limit: limitValue,
          });
          let docs = getCollectionDocs(collectionName);
          for (const clause of whereList) {
            if (clause.op === '==') {
              docs = docs.filter(
                (entry) => readFieldValue(entry, clause.field) === clause.value,
              );
            }
          }
          const order = orderByList[0];
          if (order !== undefined) {
            docs = [...docs].sort((left, right) => {
              const cmp = compareValues(
                readFieldValue(left, order.field),
                readFieldValue(right, order.field),
              );
              return order.direction === 'desc' ? -cmp : cmp;
            });
          }
          if (limitValue !== null) {
            docs = docs.slice(0, limitValue);
          }
          const snapshots = docs.map((entry) => ({
            id: entry.id,
            exists: true,
            data: () => entry.data,
          }));
          return Promise.resolve({
            docs: snapshots,
            empty: snapshots.length === 0,
            size: snapshots.length,
          });
        },
      };
      return queryObj;
    };

    const fakeDb = {
      collection(collectionName: string) {
        return {
          ...buildQuery(collectionName, [], [], null),
          doc(docId: string) {
            return {
              id: docId,
              path: `${collectionName}/${docId}`,
              get: () => Promise.resolve(makeSnapshot(collectionName, docId)),
            };
          },
        };
      },
      getAll(...refs: readonly { readonly path: string }[]) {
        const snapshots = refs.map((ref) => {
          const [collectionName = '', docId = ''] = ref.path.split('/');
          return makeSnapshot(collectionName, docId);
        });
        return Promise.resolve(snapshots);
      },
    };

    // Narrowing the in-memory test double at the unit-test boundary because
    // `@google-cloud/firestore`'s `Firestore` class carries private fields.
    return fakeDb as unknown as Firestore;
  }
}

function createStoredVacancy(input: {
  readonly source: SourceKey;
  readonly externalId: string;
  readonly title: string;
  readonly employerName: string;
  readonly descriptionText: string;
  readonly locationText: string | null;
  readonly workLocation: IngestedVacancy['content']['workLocation'];
  readonly requiredLanguages: IngestedVacancy['content']['requiredLanguages'];
  readonly externalUrl: string | null;
}): IngestedVacancy & {
  readonly source: SourceKey;
  readonly dedupKey: string;
} {
  const recordId = deriveRecordId(input.source, input.externalId);
  const content: IngestedVacancy['content'] = {
    title: input.title,
    employerName: input.employerName,
    sourceEmployerKey: `${input.source}-employer`,
    description: {
      coverage: 'full_as_supplied',
      format: 'text',
      original: input.descriptionText,
      text: input.descriptionText,
    },
    locationText: input.locationText,
    workLocation: input.workLocation,
    timezones: { kind: 'unknown' },
    employerCountry: { kind: 'unknown' },
    postingLanguage: { kind: 'unknown' },
    requiredLanguages: input.requiredLanguages,
    contractualEligibility: { kind: 'unknown' },
    employmentTypes: ['Full-time'],
    seniority: ['Senior'],
    application: {
      destination:
        input.externalUrl === null
          ? null
          : { kind: 'employer_ats', url: input.externalUrl },
      applicationEmail: null,
      generalContactEmail: null,
    },
  };
  const dedupKey = deriveDuplicateKey(content);
  const contentHash = hashIngestionJson(projectSignificantContent(content));
  const fingerprint = `v1:${createHash('sha256')
    .update(recordId)
    .digest('hex')}`;

  return {
    source: input.source,
    dedupKey,
    identity: {
      source: input.source,
      externalId: input.externalId,
      recordId,
    },
    origin: {
      sourceName: input.source === 'jobicy' ? 'Jobicy' : 'Himalayas',
      listingUrl: input.externalUrl,
      attributionUrl:
        input.source === 'jobicy'
          ? 'https://jobicy.com/'
          : 'https://himalayas.app/',
      policyRevision: 'fixture-v1',
      runId: RUN_ID_LATEST,
    },
    observedAt: OBSERVED_AT,
    publishedAt: '2026-12-27T09:00:00.000Z',
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content,
    firstSeenAt: OBSERVED_AT,
    lastSeenAt: OBSERVED_AT,
    firstRunId: RUN_ID_LATEST,
    lastRunId: RUN_ID_LATEST,
    firstPublishedAt: '2026-12-27T09:00:00.000Z',
    firstSourceUpdatedAt: null,
    firstDedupKey: dedupKey,
    firstDedupFingerprint: fingerprint,
    lastSourceDateChangeAt: null,
    revision: 1,
    contentHash,
    changedAt: null,
    changeFields: [],
    availability:
      input.source === 'jobicy'
        ? {
            state: 'open',
            reason: 'jobicy_active',
            checkedAt: OBSERVED_AT,
            providerCheckedAt: OBSERVED_AT,
          }
        : {
            state: 'open',
            reason: 'himalayas_200',
            checkedAt: OBSERVED_AT,
            providerCheckedAt: null,
          },
    lastStatusAttemptAt: null,
    statusPendingReason: null,
    deleteAt: DELETE_AT,
    duplicate: null,
    noveltyEvidence: { pair: null, bucketPending: false },
    review: null,
  };
}

function createDirectRankDoc(input: {
  readonly vacancy: IngestedVacancy;
  readonly quoteSentence: string;
  readonly accepted: Omit<RankingDecisionsResult, 'id' | 'excerpt'>;
  readonly includeExcerpt: boolean;
  readonly updatedAtMs: number;
}): { readonly docId: string; readonly data: Record<string, unknown> } {
  const recordId = input.vacancy.identity.recordId;
  const prepared = prepareRankingDecisionsInputV1(SYNTHETIC_PROFILE, {
    datasetId: DATASET_ID,
    campaignId: sourceRankingCampaign,
    caseId: recordId,
    observation: sourceRankingObservation(input.vacancy),
    revision: input.vacancy.revision,
  });
  if (prepared.kind !== 'ok') {
    throw new Error(
      `Failed to prepare synthetic ranking input: ${prepared.problem.code}`,
    );
  }
  const { rankingInputText, spanMap, identity } = prepared.value;
  const segments = readRankingDecisionsProjection(rankingInputText, spanMap);
  if (segments === null) {
    throw new Error('Prepared synthetic ranking input failed projection check');
  }

  let excerpt: RankingDecisionsResult['excerpt'] = { choice: 'insufficient' };
  if (input.includeExcerpt) {
    const matchedIndex = spanMap.findIndex(([segmentIndex, start, end]) => {
      const segmentText = segments[segmentIndex]?.text ?? '';
      return segmentText.slice(start, end) === input.quoteSentence;
    });
    const spanIndex = matchedIndex >= 0 ? matchedIndex : 0;
    const chosenSpan = spanMap[spanIndex];
    if (chosenSpan === undefined) {
      throw new Error('Expected at least one span in prepared spanMap');
    }
    excerpt = {
      choice: `sentence_${String(spanIndex + 1)}`,
      span: chosenSpan,
    };
  }

  const accepted: RankingDecisionsResult = {
    id: 'p1',
    ...input.accepted,
    excerpt,
  };
  const docId = directRankDocId('prod-eu-worker', DATASET_ID, recordId);

  return {
    docId,
    data: {
      schemaVersion: rankingDecisionsVersion,
      datasetId: DATASET_ID,
      recordId,
      applicability: sourceRankingMember(DATASET_ID, input.vacancy),
      identity: {
        datasetId: identity.datasetId,
        campaignId: identity.campaignId,
        caseId: identity.caseId,
        revision: identity.revision,
        profile: identity.profile,
        provenance: identity.provenance,
        inputSha256: identity.inputSha256,
        spanMapSha256: identity.spanMapSha256,
        ...rankingDecisionsPins,
        providerProjectId: 'demo-job-scout-test',
        model: rankingDecisionsModel,
        endpoint: rankingDecisionsEndpoint,
      },
      rankingInputText,
      sentenceSpans: storeSpans(spanMap),
      request: {
        captureSha256: SHA_A,
        captureBytes: 512,
        bodySha256: SHA_B,
        bodyBytes: 512,
        descriptorSha256: SHA_C,
      },
      accepted,
      updatedAtMs: input.updatedAtMs,
    },
  };
}

function createWorkerRun(
  overrides: Partial<WorkerRunSummary> = {},
): WorkerRunSummary {
  return {
    runId: RUN_ID_LATEST,
    datasetId: DATASET_ID,
    scopeId: 'prod-eu-worker',
    startedAt: '2026-12-28T10:00:00.000Z',
    endedAt: '2026-12-28T10:03:00.000Z',
    status: 'completed',
    sources: ['jobicy', 'himalayas'],
    fetchedCount: 12,
    deduplicatedCount: 10,
    prefilteredCount: 0,
    rankedCount: 3,
    reusedCount: 0,
    unrankedCount: 0,
    verdictCounts: {
      apply: 1,
      maybe: 1,
      skip: 1,
    },
    interrupted: false,
    errorCode: null,
    ...overrides,
  };
}

describe('readInboxSnapshot', () => {
  it('reads latest worker run summary and joins active vacancies with direct ranks', async () => {
    const fake = new InMemoryFirestoreDouble();

    const olderRun = createWorkerRun({
      runId: RUN_ID_OLDER,
      startedAt: '2026-12-27T07:00:00.000Z',
      endedAt: '2026-12-27T07:02:00.000Z',
      fetchedCount: 4,
    });
    const latestRun = createWorkerRun();
    fake.setDoc('workerRuns', olderRun.runId, olderRun);
    fake.setDoc('workerRuns', latestRun.runId, latestRun);

    const worthExploringQuote =
      'Remote across Germany and EU with TypeScript and Next.js.';
    const worthExploringVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '101',
      title: 'Senior TypeScript Engineer',
      employerName: 'Nordic Cloud GmbH',
      descriptionText: `${worthExploringQuote} English required.`,
      locationText: 'Berlin, Germany',
      workLocation: { kind: 'countries', values: ['DE'] },
      requiredLanguages: {
        kind: 'stated',
        text: 'English fluent',
        field: 'description',
      },
      externalUrl: 'https://apply.example/jobs/101',
    });

    const maybeVacancy = createStoredVacancy({
      source: 'himalayas',
      externalId: 'https://himalayas.app/companies/acme/jobs/platform-eng',
      title: 'Platform Engineer',
      employerName: 'Acme Systems',
      descriptionText: 'Build distributed services in Node.js and Go.',
      locationText: null,
      workLocation: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://himalayas.app/companies/acme/jobs/platform-eng',
    });

    const skipQuote = 'Applicants must reside in the United States only.';
    const skipVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '103',
      title: 'US-Only Staff Engineer',
      employerName: 'Pacific Corp',
      descriptionText: `${skipQuote} React and TypeScript.`,
      locationText: 'Austin, US',
      workLocation: { kind: 'countries', values: ['US'] },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://apply.example/jobs/103',
    });

    fake.setDoc(
      'ingestionVacancies',
      worthExploringVacancy.identity.recordId,
      worthExploringVacancy,
    );
    fake.setDoc(
      'ingestionVacancies',
      maybeVacancy.identity.recordId,
      maybeVacancy,
    );
    fake.setDoc(
      'ingestionVacancies',
      skipVacancy.identity.recordId,
      skipVacancy,
    );

    const rankApply = createDirectRankDoc({
      vacancy: worthExploringVacancy,
      quoteSentence: worthExploringQuote,
      accepted: {
        rawScore: 4,
        priority: 80,
        technical: 'direct',
        eligibility: 'no_conflict',
        reason: 'direct_alignment',
      },
      includeExcerpt: true,
      updatedAtMs: 1_766_916_200_000,
    });
    const rankMaybe = createDirectRankDoc({
      vacancy: maybeVacancy,
      quoteSentence: 'Build distributed services in Node.js and Go.',
      accepted: {
        rawScore: 3,
        priority: 60,
        technical: 'transfer',
        eligibility: 'uncertain',
        reason: 'eligibility_unknown',
      },
      includeExcerpt: false,
      updatedAtMs: 1_766_916_100_000,
    });
    const rankSkip = createDirectRankDoc({
      vacancy: skipVacancy,
      quoteSentence: skipQuote,
      accepted: {
        rawScore: 0,
        priority: 0,
        technical: 'direct',
        eligibility: 'conflict',
        reason: 'hard_conflict',
      },
      includeExcerpt: true,
      updatedAtMs: 1_766_916_000_000,
    });

    fake.setDoc('screeningDirectRanks', rankApply.docId, rankApply.data);
    fake.setDoc('screeningDirectRanks', rankMaybe.docId, rankMaybe.data);
    fake.setDoc('screeningDirectRanks', rankSkip.docId, rankSkip.data);

    const snapshot = await readInboxSnapshot(fake.asFirestore());

    expect(snapshot.latestRun).toEqual(latestRun);
    expect(snapshot.limit).toBeLessThanOrEqual(200);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.skippedOrphanCount).toBe(0);
    expect(snapshot.skippedMalformedCount).toBe(0);
    expect(snapshot.items).toHaveLength(3);

    const byId = new Map(snapshot.items.map((item) => [item.recordId, item]));
    const applyItem = byId.get(worthExploringVacancy.identity.recordId);
    const maybeItem = byId.get(maybeVacancy.identity.recordId);
    const skipItem = byId.get(skipVacancy.identity.recordId);

    expect(applyItem).toBeDefined();
    expect(applyItem?.verdict).toBe('worth_exploring');
    expect(applyItem?.title).toBe('Senior TypeScript Engineer');
    expect(applyItem?.employerName).toBe('Nordic Cloud GmbH');
    expect(applyItem?.remoteFromGermany).toBe('allowed');
    expect(applyItem?.statedLanguages).toBe('English fluent');
    expect(applyItem?.sourceQuotes).toContain(worthExploringQuote);
    expect(applyItem?.modelInterpretation.length).toBeGreaterThan(0);
    expect(applyItem?.externalUrl).toBe('https://apply.example/jobs/101');

    expect(maybeItem).toBeDefined();
    expect(maybeItem?.verdict).toBe('maybe');
    expect(maybeItem?.employerLocation).toBeNull();
    expect(maybeItem?.remoteFromGermany).toBe('unknown');
    expect(maybeItem?.statedLanguages).toBeNull();
    expect(maybeItem?.uncertainties.length).toBeGreaterThan(0);

    expect(skipItem).toBeDefined();
    expect(skipItem?.verdict).toBe('skip');
    expect(skipItem?.sourceQuotes).toContain(skipQuote);
    expect(skipItem?.blockers.length).toBeGreaterThan(0);

    // INV-1: Every Firestore collection query stays bounded and uses at most one orderBy.
    expect(fake.queries.length).toBeGreaterThan(0);
    for (const query of fake.queries) {
      expect(query.orderByFields.length).toBeLessThanOrEqual(1);
      expect(query.limit).not.toBeNull();
      expect(query.limit ?? 0).toBeLessThanOrEqual(1_001);
    }
  });

  it('handles empty collections, orphan ranks, and bounded limits safely', async () => {
    // 1. Empty Firestore returns a clean empty snapshot without throwing
    const emptyFake = new InMemoryFirestoreDouble();
    const emptySnapshot = await readInboxSnapshot(emptyFake.asFirestore());

    expect(emptySnapshot.latestRun).toBeNull();
    expect(emptySnapshot.items).toEqual([]);
    expect(emptySnapshot.truncated).toBe(false);
    expect(emptySnapshot.skippedOrphanCount).toBe(0);
    expect(emptySnapshot.skippedMalformedCount).toBe(0);

    // 2. Orphan ranks and malformed documents are skipped safely without throwing
    const mixedFake = new InMemoryFirestoreDouble();
    const validVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '201',
      title: 'Frontend Engineer',
      employerName: 'Clear View GmbH',
      descriptionText: 'React and TypeScript in Germany.',
      locationText: 'Munich, Germany',
      workLocation: { kind: 'countries', values: ['DE'] },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://apply.example/jobs/201',
    });
    const orphanVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '202',
      title: 'Missing Vacancy Record',
      employerName: 'Ghost Co',
      descriptionText: 'This vacancy doc is not written to ingestionVacancies.',
      locationText: null,
      workLocation: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: null,
    });

    mixedFake.setDoc(
      'ingestionVacancies',
      validVacancy.identity.recordId,
      validVacancy,
    );
    mixedFake.setDoc('ingestionVacancies', 'malformed-vacancy-doc', {
      broken: true,
    });

    const validRank = createDirectRankDoc({
      vacancy: validVacancy,
      quoteSentence: 'React and TypeScript in Germany.',
      accepted: {
        rawScore: 4,
        priority: 80,
        technical: 'direct',
        eligibility: 'no_conflict',
        reason: 'direct_alignment',
      },
      includeExcerpt: true,
      updatedAtMs: 1_766_916_300_000,
    });
    const orphanRank = createDirectRankDoc({
      vacancy: orphanVacancy,
      quoteSentence: 'This vacancy doc is not written to ingestionVacancies.',
      accepted: {
        rawScore: 3,
        priority: 60,
        technical: 'transfer',
        eligibility: 'uncertain',
        reason: 'eligibility_unknown',
      },
      includeExcerpt: true,
      updatedAtMs: 1_766_916_250_000,
    });

    mixedFake.setDoc('screeningDirectRanks', validRank.docId, validRank.data);
    mixedFake.setDoc('screeningDirectRanks', orphanRank.docId, orphanRank.data);
    mixedFake.setDoc('screeningDirectRanks', 'malformed-rank-doc', {
      schemaVersion: 'unknown-version',
      corrupted: 42,
    });
    mixedFake.setDoc('workerRuns', 'malformed-run-doc', {
      startedAt: '2026-12-29T00:00:00.000Z',
      status: 'not-a-status',
    });

    const mixedSnapshot = await readInboxSnapshot(mixedFake.asFirestore());
    expect(mixedSnapshot.latestRun).toBeNull();
    expect(mixedSnapshot.items).toHaveLength(1);
    expect(mixedSnapshot.items[0]?.recordId).toBe(
      validVacancy.identity.recordId,
    );
    expect(mixedSnapshot.skippedOrphanCount).toBe(1);
    expect(mixedSnapshot.skippedMalformedCount).toBeGreaterThanOrEqual(1);

    // 3. Bounded limit truncates results and clamps requests above 200
    const boundedFake = new InMemoryFirestoreDouble();
    for (let index = 1; index <= 4; index += 1) {
      const vacancy = createStoredVacancy({
        source: 'jobicy',
        externalId: String(300 + index),
        title: `Engineer ${index}`,
        employerName: `Company ${index}`,
        descriptionText: `Role ${index} description in Europe.`,
        locationText: 'Remote, Europe',
        workLocation: { kind: 'worldwide' },
        requiredLanguages: { kind: 'unknown' },
        externalUrl: `https://apply.example/jobs/${300 + index}`,
      });
      const rank = createDirectRankDoc({
        vacancy,
        quoteSentence: `Role ${index} description in Europe.`,
        accepted: {
          rawScore: 4,
          priority: 80,
          technical: 'direct',
          eligibility: 'no_conflict',
          reason: 'direct_alignment',
        },
        includeExcerpt: true,
        updatedAtMs: 1_766_916_000_000 + index * 1_000,
      });
      boundedFake.setDoc(
        'ingestionVacancies',
        vacancy.identity.recordId,
        vacancy,
      );
      boundedFake.setDoc('screeningDirectRanks', rank.docId, rank.data);
    }

    const limitedSnapshot = await readInboxSnapshot(boundedFake.asFirestore(), {
      limit: 2,
    });
    expect(limitedSnapshot.items).toHaveLength(2);
    expect(limitedSnapshot.limit).toBe(2);
    expect(limitedSnapshot.truncated).toBe(true);

    const clampedSnapshot = await readInboxSnapshot(boundedFake.asFirestore(), {
      limit: 500,
    });
    expect(clampedSnapshot.limit).toBeLessThanOrEqual(200);
    expect(clampedSnapshot.items).toHaveLength(4);
  });

  it('prioritizes older worth_exploring and maybe ranks ahead of newer skip ranks within the limit', async () => {
    const fake = new InMemoryFirestoreDouble();

    const olderWorthExploring = createStoredVacancy({
      source: 'jobicy',
      externalId: '401',
      title: 'Senior TypeScript Engineer',
      employerName: 'Example EU GmbH',
      descriptionText: 'Remote TypeScript role across Germany and EU.',
      locationText: 'Remote, Europe',
      workLocation: { kind: 'worldwide' },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://apply.example/jobs/401',
    });
    const olderMaybe = createStoredVacancy({
      source: 'himalayas',
      externalId: 'https://himalayas.app/companies/example/jobs/402',
      title: 'Full-Stack Developer',
      employerName: 'Example Remote Co',
      descriptionText: 'TypeScript and React product work.',
      locationText: 'Europe',
      workLocation: { kind: 'worldwide' },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://apply.example/jobs/402',
    });
    const newerSkip1 = createStoredVacancy({
      source: 'greenhouse',
      externalId: 'acmecloud:9001',
      title: 'Unrelated Hardware Engineer',
      employerName: 'Acme Cloud',
      descriptionText: 'On-site hardware engineering.',
      locationText: 'Austin, TX',
      workLocation: { kind: 'countries', values: ['US'] },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://boards.greenhouse.io/acmecloud/jobs/9001',
    });
    const newerSkip2 = createStoredVacancy({
      source: 'greenhouse',
      externalId: 'acmecloud:9002',
      title: 'Unrelated Sales Engineer',
      employerName: 'Acme Cloud',
      descriptionText: 'US sales engineering.',
      locationText: 'New York, NY',
      workLocation: { kind: 'countries', values: ['US'] },
      requiredLanguages: { kind: 'unknown' },
      externalUrl: 'https://boards.greenhouse.io/acmecloud/jobs/9002',
    });

    for (const vacancy of [
      olderWorthExploring,
      olderMaybe,
      newerSkip1,
      newerSkip2,
    ]) {
      fake.setDoc('ingestionVacancies', vacancy.identity.recordId, vacancy);
    }

    const ranks = [
      createDirectRankDoc({
        vacancy: olderWorthExploring,
        quoteSentence: 'Remote TypeScript role across Germany and EU.',
        accepted: {
          rawScore: 4,
          priority: 80,
          technical: 'direct',
          eligibility: 'no_conflict',
          reason: 'direct_alignment',
        },
        includeExcerpt: true,
        updatedAtMs: 1_766_916_000_000,
      }),
      createDirectRankDoc({
        vacancy: olderMaybe,
        quoteSentence: 'TypeScript and React product work.',
        accepted: {
          rawScore: 3,
          priority: 60,
          technical: 'transfer',
          eligibility: 'uncertain',
          reason: 'eligibility_unknown',
        },
        includeExcerpt: false,
        updatedAtMs: 1_766_916_100_000,
      }),
      createDirectRankDoc({
        vacancy: newerSkip1,
        quoteSentence: 'On-site hardware engineering.',
        accepted: {
          rawScore: 0,
          priority: 0,
          technical: 'direct',
          eligibility: 'conflict',
          reason: 'hard_conflict',
        },
        includeExcerpt: true,
        updatedAtMs: 1_766_916_500_000,
      }),
      createDirectRankDoc({
        vacancy: newerSkip2,
        quoteSentence: 'US sales engineering.',
        accepted: {
          rawScore: 0,
          priority: 0,
          technical: 'direct',
          eligibility: 'conflict',
          reason: 'hard_conflict',
        },
        includeExcerpt: true,
        updatedAtMs: 1_766_916_600_000,
      }),
    ];

    for (const rank of ranks) {
      fake.setDoc('screeningDirectRanks', rank.docId, rank.data);
    }

    const snapshot = await readInboxSnapshot(fake.asFirestore(), { limit: 3 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.items.map((item) => item.verdict)).toStrictEqual([
      'worth_exploring',
      'maybe',
      'skip',
    ]);
    expect(snapshot.items.map((item) => item.source)).toStrictEqual([
      'jobicy',
      'himalayas',
      'greenhouse',
    ]);
    expect(snapshot.items[2]?.recordId).toBe(newerSkip2.identity.recordId);
  });
});
