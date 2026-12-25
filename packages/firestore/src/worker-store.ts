import { FieldPath, type Firestore } from '@google-cloud/firestore';
import {
  DEFAULT_WORKER_CONFIG_DOC_ID,
  fixtureSourceAuthoritySchema,
  ingestionUuidSchema,
  sourceRankingMember,
  workerConfigDocIdSchema,
  workerJobConfigSchema,
  workerRunSummarySchema,
  type IngestedVacancy,
  type SourceHealth,
  type SourceKey,
  type WorkerJobConfig,
  type WorkerRunSummary,
} from '@job-scout/core';
import {
  ingestionDocuments,
  publicHealth,
  readControl,
  readSource,
} from './ingestion/documents.ts';
import { readVacancy } from './ingestion/vacancy-write.ts';
import type { SourceRankingCandidate } from './screening/source-ranking.ts';

export const WORKER_COLLECTIONS = Object.freeze({
  config: 'workerConfig',
  runs: 'workerRuns',
});

const DEFAULT_CANDIDATE_LIMIT = 1_000;
const MAX_CANDIDATE_LIMIT = 2_800;

/**
 * Reads and Zod-validates `workerConfig/<docId>`.
 * Returns `null` when the document does not exist; throws on invalid doc IDs or malformed documents.
 */
export async function readWorkerJobConfig(
  db: Firestore,
  docId: string = DEFAULT_WORKER_CONFIG_DOC_ID,
): Promise<WorkerJobConfig | null> {
  const validatedDocId = workerConfigDocIdSchema.parse(docId);
  const snapshot = await db
    .collection(WORKER_COLLECTIONS.config)
    .doc(validatedDocId)
    .get();
  if (!snapshot.exists) {
    return null;
  }
  return workerJobConfigSchema.parse(snapshot.data());
}

function buildActiveAuthority(datasetId: string, vacancy: IngestedVacancy) {
  const providerCheckedAt =
    vacancy.availability.providerCheckedAt ?? vacancy.observedAt;
  const candidateReceivedAt =
    vacancy.availability.checkedAt ?? vacancy.observedAt;
  const receivedAt =
    Date.parse(candidateReceivedAt) >= Date.parse(providerCheckedAt)
      ? candidateReceivedAt
      : providerCheckedAt;

  return fixtureSourceAuthoritySchema.parse({
    member: sourceRankingMember(datasetId, vacancy),
    permission: 'controlled_offline',
    state: 'active',
    providerCheckedAt,
    receivedAt,
  });
}

/**
 * Lists active ingested vacancy candidates for `datasetId` without requiring
 * emulator-only `ScreeningTarget` or composite Firestore indexes.
 */
export async function listActiveDatasetCandidates(
  db: Firestore,
  datasetId: string,
  options?: { readonly limit?: number },
): Promise<readonly SourceRankingCandidate[]> {
  const validatedDatasetId = ingestionUuidSchema.parse(datasetId);
  const requestedLimit = options?.limit ?? DEFAULT_CANDIDATE_LIMIT;
  const limit = Math.max(
    1,
    Math.min(MAX_CANDIDATE_LIMIT, Math.trunc(requestedLimit)),
  );

  const ingestion = ingestionDocuments(db);
  const control = readControl(await ingestion.control.get());
  if (control?.datasetId !== validatedDatasetId) {
    return [];
  }

  const [jobicySnap, himalayasSnap] = await db.getAll(
    ingestion.source('jobicy'),
    ingestion.source('himalayas'),
  );
  const jobicySource = jobicySnap ? readSource(jobicySnap, 'jobicy') : null;
  const himalayasSource = himalayasSnap
    ? readSource(himalayasSnap, 'himalayas')
    : null;
  const healthBySource: Partial<Record<SourceKey, SourceHealth>> = {};
  if (jobicySource !== null) {
    healthBySource.jobicy = publicHealth(jobicySource);
  }
  if (himalayasSource !== null) {
    healthBySource.himalayas = publicHealth(himalayasSource);
  }

  const vacancySnapshots = await ingestion.vacancies
    .orderBy(FieldPath.documentId())
    .limit(limit)
    .get();

  const candidates: SourceRankingCandidate[] = [];
  for (const doc of vacancySnapshots.docs) {
    const stored = readVacancy(doc);
    if (stored === null) {
      continue;
    }
    const { source: _source, dedupKey: _dedupKey, ...vacancy } = stored;
    if (vacancy.availability.state === 'closed') {
      continue;
    }
    const health = healthBySource[vacancy.identity.source];
    if (health === undefined) {
      continue;
    }
    candidates.push({
      vacancy,
      health,
      authority: buildActiveAuthority(validatedDatasetId, vacancy),
    });
  }

  return candidates;
}

/**
 * Validates and persists a non-sensitive execution summary under `workerRuns/<runId>`.
 */
export async function saveWorkerRunSummary(
  db: Firestore,
  summary: WorkerRunSummary,
): Promise<void> {
  const validated = workerRunSummarySchema.parse(summary);
  await db
    .collection(WORKER_COLLECTIONS.runs)
    .doc(validated.runId)
    .set(validated);
}
