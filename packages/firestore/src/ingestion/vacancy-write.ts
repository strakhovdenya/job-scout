import type { DocumentSnapshot } from '@google-cloud/firestore';
import {
  canonicalIngestionJson,
  deriveDedupFingerprint,
  deriveDuplicateKey,
  hashIngestionJson,
  ingestedVacancySchema,
  projectSignificantContent,
  significantChangeFields,
  type IngestedVacancy,
  type SourceKey,
  type VacancyObservation,
} from '@job-scout/core';
import { IngestionRepositoryError } from './contracts.ts';

type StoredVacancy = IngestedVacancy & { source: SourceKey; dedupKey: string };
type Change =
  'newRecords' | 'modifiedRecords' | 'unchangedRecords' | 'dateOnlyRecords';
const RETENTION_MS = 7 * 86_400_000;
const MAX_DOCUMENT_BYTES = 160 * 1024;

export function readVacancy(snapshot: DocumentSnapshot): StoredVacancy | null {
  if (!snapshot.exists) {
    return null;
  }
  const { source, dedupKey, ...body } = snapshot.data() ?? {};
  const parsed = ingestedVacancySchema.safeParse(body);
  if (
    !parsed.success ||
    snapshot.id !== parsed.data.identity.recordId ||
    source !== parsed.data.identity.source ||
    dedupKey !== deriveDuplicateKey(parsed.data.content) ||
    Buffer.byteLength(JSON.stringify(snapshot.data())) > MAX_DOCUMENT_BYTES
  ) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return {
    ...parsed.data,
    source: parsed.data.identity.source,
    dedupKey: deriveDuplicateKey(parsed.data.content),
  };
}

function diagnostics(
  record: IngestedVacancy['diagnostics'],
  diagnostic: 'older_source_version' | 'source_version_conflict',
): IngestedVacancy['diagnostics'] {
  const original = record.filter(
    (code) =>
      code !== 'older_source_version' && code !== 'source_version_conflict',
  );
  return [...original.slice(0, 15), diagnostic];
}

export function updateVacancy(
  current: StoredVacancy | null,
  observation: VacancyObservation,
): { record: StoredVacancy; change: Change } {
  const {
    identity,
    content,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    origin,
  } = observation;
  const significant = projectSignificantContent(content);
  const contentHash = hashIngestionJson(significant);
  const dedupKey = deriveDuplicateKey(content);
  const deleteAt = new Date(
    Date.parse(observedAt) + RETENTION_MS,
  ).toISOString();
  const seen = { lastSeenAt: observedAt, lastRunId: origin.runId };
  if (current === null) {
    return {
      change: 'newRecords',
      record: {
        ...observation,
        ...seen,
        source: identity.source,
        dedupKey,
        firstSeenAt: observedAt,
        firstRunId: origin.runId,
        firstPublishedAt: publishedAt,
        firstSourceUpdatedAt: sourceUpdatedAt,
        firstDedupKey: dedupKey,
        firstDedupFingerprint: deriveDedupFingerprint({
          identity,
          content,
          revision: 1,
          review: null,
        }),
        lastSourceDateChangeAt: null,
        revision: 1,
        contentHash,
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
        deleteAt,
        duplicate: null,
        review: null,
        noveltyEvidence: { pair: null, bucketPending: false },
      },
    };
  }
  if (observedAt < current.lastSeenAt) {
    throw new IngestionRepositoryError('invalid_input');
  }
  if (
    sourceUpdatedAt !== null &&
    current.sourceUpdatedAt !== null &&
    sourceUpdatedAt < current.sourceUpdatedAt
  ) {
    return {
      change: 'unchangedRecords',
      record: {
        ...current,
        ...seen,
        diagnostics: diagnostics(current.diagnostics, 'older_source_version'),
      },
    };
  }
  const hasDateChange =
    publishedAt !== current.publishedAt ||
    sourceUpdatedAt !== current.sourceUpdatedAt ||
    expiresAt !== current.expiresAt;
  const updated: StoredVacancy = {
    ...current,
    ...observation,
    ...seen,
    contentHash,
    dedupKey,
    deleteAt,
    lastSourceDateChangeAt: hasDateChange
      ? observedAt
      : current.lastSourceDateChangeAt,
  };
  if (contentHash === current.contentHash) {
    return {
      change: hasDateChange ? 'dateOnlyRecords' : 'unchangedRecords',
      record: updated,
    };
  }
  const previous = projectSignificantContent(current.content);
  updated.revision = current.revision + 1;
  updated.changedAt = observedAt;
  updated.changeFields = significantChangeFields.filter(
    (_, index) =>
      canonicalIngestionJson(previous[index + 1]) !==
      canonicalIngestionJson(significant[index + 1]),
  );
  if (sourceUpdatedAt !== null && sourceUpdatedAt === current.sourceUpdatedAt) {
    updated.diagnostics = diagnostics(
      observation.diagnostics,
      'source_version_conflict',
    );
  }
  return { change: 'modifiedRecords', record: updated };
}

export function validateVacancyWrite(record: StoredVacancy): void {
  const { source, dedupKey, ...body } = record;
  if (
    !ingestedVacancySchema.safeParse(body).success ||
    source !== body.identity.source ||
    dedupKey !== deriveDuplicateKey(body.content) ||
    Buffer.byteLength(JSON.stringify(record)) > MAX_DOCUMENT_BYTES
  ) {
    throw new IngestionRepositoryError('unusable_record');
  }
}
