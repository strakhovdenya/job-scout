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
} from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import {
  VACANCY_DECISIONS_COLLECTION,
  directRankDocId,
  readInboxSnapshot,
  saveVacancyDecision,
} from './index.ts';

const DATASET_ID = '3173e788-c529-4027-84c6-b3957b8651fb';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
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
  return field === '__name__' ? doc.id : doc.data[field];
}

function compareValues(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  const leftText =
    typeof left === 'string' ||
    typeof left === 'number' ||
    typeof left === 'boolean'
      ? String(left)
      : '';
  const rightText =
    typeof right === 'string' ||
    typeof right === 'number' ||
    typeof right === 'boolean'
      ? String(right)
      : '';
  if (leftText < rightText) {
    return -1;
  }
  if (leftText > rightText) {
    return 1;
  }
  return 0;
}

class InMemoryDecisionsFirestoreDouble {
  private readonly store = new Map<
    string,
    Map<string, Record<string, unknown>>
  >();
  readonly queries: RecordedQuery[] = [];
  readonly getAllPaths: string[][] = [];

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

  getDoc(
    collectionName: string,
    docId: string,
  ): Record<string, unknown> | undefined {
    const raw = this.store.get(collectionName)?.get(docId);
    return raw === undefined ? undefined : structuredClone(raw);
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
        return { id: docId, exists: false, data: () => undefined };
      }
      const cloned = structuredClone(raw);
      return { id: docId, exists: true, data: () => cloned };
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
    ) => ({
      orderBy(field: string | FieldPath, direction: 'asc' | 'desc' = 'asc') {
        const nextField = fieldName(field);
        const nextOrderBy = [...orderByList, { field: nextField, direction }];
        if (nextOrderBy.length > 1) {
          throw new Error(
            `Composite index prohibited (INV-1): multiple orderBy on ${collectionName}`,
          );
        }
        if (whereList.some((clause) => clause.field !== nextField)) {
          throw new Error(
            `Composite index prohibited (INV-1): where + orderBy mismatch on ${collectionName}`,
          );
        }
        return buildQuery(collectionName, nextOrderBy, whereList, limitValue);
      },
      where(field: string | FieldPath, op: string, value: unknown) {
        const nextField = fieldName(field);
        const nextWhere = [...whereList, { field: nextField, op, value }];
        if (orderByList.some((clause) => clause.field !== nextField)) {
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
    });

    const fakeDb = {
      collection: (collectionName: string) => ({
        ...buildQuery(collectionName, [], [], null),
        doc: (docId: string) => ({
          id: docId,
          path: `${collectionName}/${docId}`,
          get: () => Promise.resolve(makeSnapshot(collectionName, docId)),
          set: (data: Record<string, unknown>) => {
            this.setDoc(collectionName, docId, data);
            return Promise.resolve();
          },
        }),
      }),
      getAll: (...refs: readonly { readonly path: string }[]) => {
        this.getAllPaths.push(refs.map((ref) => ref.path));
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
}): IngestedVacancy & {
  readonly source: SourceKey;
  readonly dedupKey: string;
} {
  const recordId = deriveRecordId(input.source, input.externalId);
  const jobUrl =
    input.source === 'himalayas'
      ? input.externalId
      : `https://apply.example/jobs/${input.externalId}`;
  const descriptionText = 'Remote across Germany and EU with TypeScript.';
  const content: IngestedVacancy['content'] = {
    title: input.title,
    employerName: input.employerName,
    sourceEmployerKey: `${input.source}-employer`,
    description: {
      coverage: 'full_as_supplied',
      format: 'text',
      original: descriptionText,
      text: descriptionText,
    },
    locationText: 'Berlin, Germany',
    workLocation: { kind: 'countries', values: ['DE'] },
    timezones: { kind: 'unknown' },
    employerCountry: { kind: 'unknown' },
    postingLanguage: { kind: 'unknown' },
    requiredLanguages: { kind: 'unknown' },
    contractualEligibility: { kind: 'unknown' },
    employmentTypes: ['Full-time'],
    seniority: ['Senior'],
    application: {
      destination: {
        kind: 'employer_ats',
        url: jobUrl,
      },
      applicationEmail: null,
      generalContactEmail: null,
    },
  };
  const dedupKey = deriveDuplicateKey(content);
  const contentHash = hashIngestionJson(projectSignificantContent(content));
  const fingerprint = `v1:${createHash('sha256').update(recordId).digest('hex')}`;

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
      listingUrl: jobUrl,
      attributionUrl:
        input.source === 'jobicy'
          ? 'https://jobicy.com/'
          : 'https://himalayas.app/',
      policyRevision: 'fixture-v1',
      runId: RUN_ID,
    },
    observedAt: OBSERVED_AT,
    publishedAt: '2026-12-27T09:00:00.000Z',
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content,
    firstSeenAt: OBSERVED_AT,
    lastSeenAt: OBSERVED_AT,
    firstRunId: RUN_ID,
    lastRunId: RUN_ID,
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

function createDirectRankDoc(
  vacancy: IngestedVacancy,
  updatedAtMs: number,
): { readonly docId: string; readonly data: Record<string, unknown> } {
  const recordId = vacancy.identity.recordId;
  const prepared = prepareRankingDecisionsInputV1(SYNTHETIC_PROFILE, {
    datasetId: DATASET_ID,
    campaignId: sourceRankingCampaign,
    caseId: recordId,
    observation: sourceRankingObservation(vacancy),
    revision: vacancy.revision,
  });
  if (prepared.kind !== 'ok') {
    throw new Error(
      `Failed to prepare ranking input: ${prepared.problem.code}`,
    );
  }
  const { rankingInputText, spanMap, identity } = prepared.value;
  if (readRankingDecisionsProjection(rankingInputText, spanMap) === null) {
    throw new Error('Prepared ranking input failed projection check');
  }
  const accepted: RankingDecisionsResult = {
    id: 'p1',
    rawScore: 4,
    priority: 80,
    technical: 'direct',
    eligibility: 'no_conflict',
    reason: 'direct_alignment',
    excerpt: { choice: 'insufficient' },
  };
  return {
    docId: directRankDocId('prod-eu-worker', DATASET_ID, recordId),
    data: {
      schemaVersion: rankingDecisionsVersion,
      datasetId: DATASET_ID,
      recordId,
      applicability: sourceRankingMember(DATASET_ID, vacancy),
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
      updatedAtMs,
    },
  };
}

describe('vacancyDecisions persistence and inbox snapshot integration', () => {
  it('persists decisions, defaults missing docs to new, and skips malformed decision docs', async () => {
    expect(VACANCY_DECISIONS_COLLECTION).toBe('vacancyDecisions');

    const fake = new InMemoryDecisionsFirestoreDouble();
    const db = fake.asFirestore();

    const savedVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '501',
      title: 'Staff TypeScript Engineer',
      employerName: 'Berlin Tech GmbH',
    });
    const undecidedVacancy = createStoredVacancy({
      source: 'himalayas',
      externalId:
        'https://himalayas.app/companies/remote-eu-ag/jobs/senior-full-stack-engineer',
      title: 'Senior Full-Stack Engineer',
      employerName: 'Remote EU AG',
    });
    const malformedDecisionVacancy = createStoredVacancy({
      source: 'jobicy',
      externalId: '503',
      title: 'Backend Node Engineer',
      employerName: 'Cloud Systems GmbH',
    });

    for (const [index, vacancy] of [
      savedVacancy,
      undecidedVacancy,
      malformedDecisionVacancy,
    ].entries()) {
      fake.setDoc('ingestionVacancies', vacancy.identity.recordId, vacancy);
      const rank = createDirectRankDoc(
        vacancy,
        1_766_916_000_000 + index * 1_000,
      );
      fake.setDoc('screeningDirectRanks', rank.docId, rank.data);
    }

    // 1. Persist a valid decision to single-doc key vacancyDecisions/<recordId>
    const persisted = await saveVacancyDecision(db, {
      recordId: savedVacancy.identity.recordId,
      decision: 'saved',
      updatedAt: '2026-12-29T12:00:00.000Z',
    });
    expect(persisted).toEqual({
      recordId: savedVacancy.identity.recordId,
      decision: 'saved',
      updatedAt: '2026-12-29T12:00:00.000Z',
    });
    expect(
      fake.getDoc(VACANCY_DECISIONS_COLLECTION, savedVacancy.identity.recordId),
    ).toEqual(persisted);

    // 2. Updating the same record overwrites in place (saved -> dismissed -> new)
    const dismissed = await saveVacancyDecision(db, {
      recordId: savedVacancy.identity.recordId,
      decision: 'dismissed',
      updatedAt: '2026-12-29T12:05:00.000Z',
    });
    expect(dismissed.decision).toBe('dismissed');
    expect(
      fake.getDoc(VACANCY_DECISIONS_COLLECTION, savedVacancy.identity.recordId),
    ).toEqual(dismissed);

    // 3. Seed a malformed decision document for the third vacancy
    fake.setDoc(
      VACANCY_DECISIONS_COLLECTION,
      malformedDecisionVacancy.identity.recordId,
      {
        recordId: malformedDecisionVacancy.identity.recordId,
        decision: 'corrupted_value',
      },
    );

    // 4. readInboxSnapshot joins decisions via bounded getAll, defaults missing & malformed to 'new'
    const snapshot = await readInboxSnapshot(db);
    expect(snapshot.items).toHaveLength(3);

    const byId = new Map(snapshot.items.map((item) => [item.recordId, item]));
    expect(byId.get(savedVacancy.identity.recordId)?.decision).toBe(
      'dismissed',
    );
    expect(byId.get(undecidedVacancy.identity.recordId)?.decision).toBe('new');
    expect(byId.get(malformedDecisionVacancy.identity.recordId)?.decision).toBe(
      'new',
    );

    // INV-1: Bounded getAll used for vacancyDecisions (no composite index or collection scan)
    const decisionReads = fake.getAllPaths.flatMap((batch) =>
      batch.filter((path) =>
        path.startsWith(`${VACANCY_DECISIONS_COLLECTION}/`),
      ),
    );
    expect(decisionReads).toHaveLength(3);
    expect(
      fake.queries.some(
        (query) => query.collection === VACANCY_DECISIONS_COLLECTION,
      ),
    ).toBe(false);

    // 5. Invalid input is rejected before writing to Firestore
    await expect(
      saveVacancyDecision(db, {
        recordId: '',
        decision: 'saved',
        updatedAt: '2026-12-29T12:10:00.000Z',
      }),
    ).rejects.toThrow();
  });
});
