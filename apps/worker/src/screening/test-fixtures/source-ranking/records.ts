import {
  deriveDedupFingerprint,
  deriveDuplicateKey,
  deriveRecordId,
  hashIngestionJson,
  ingestedVacancySchema,
  prepareRankingInputV1,
  projectSignificantContent,
  vacancyObservationSchema,
  type IngestedVacancy,
  type VacancyObservation,
} from '@job-scout/core';
import type {
  SourceRankingAuthority,
  SourceRankingBudget,
} from '@job-scout/firestore';
import { asOf, example } from '../ranking/evaluation.ts';

export const datasetId = 'c65a771b-86a5-43d1-b501-5cc8e03eb19d';
export const startUtc = Date.parse(asOf);
export const profile = example.profile;
export const storage: SourceRankingBudget = {
  reads: 160,
  writes: 100,
  deletes: 40,
};
export const policy = {
  policyRevision: example.vacancy.observation.origin.policyRevision,
  maxRetainedRecords: 300,
  retentionMs: 72 * 60 * 60 * 1_000,
  allowOfflineRanking: true,
};

export const instant = (ms: number) => new Date(ms).toISOString();

export function project(observation: VacancyObservation, revision: number) {
  const result = prepareRankingInputV1(profile, {
    datasetId,
    campaignId: 'source-ranking-fixture',
    caseId: observation.identity.recordId,
    observation,
    revision,
  });
  if (result.kind !== 'ok') {
    throw new Error('Expected valid projected source fixture');
  }
  return result.value;
}

export function observation(record: IngestedVacancy): VacancyObservation {
  const {
    identity,
    origin,
    content,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    diagnostics,
  } = record;
  return vacancyObservationSchema.parse({
    identity,
    origin,
    content,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    diagnostics,
  });
}

export function retained(
  externalId: string,
  description = example.vacancy.observation.content.description,
): IngestedVacancy {
  const datum = vacancyObservationSchema.parse({
    ...example.vacancy.observation,
    content: { ...example.vacancy.observation.content, description },
    identity: {
      source: 'jobicy',
      externalId,
      recordId: deriveRecordId('jobicy', externalId),
    },
  });
  const firstDedupKey = deriveDuplicateKey(datum.content);
  return ingestedVacancySchema.parse({
    ...datum,
    firstSeenAt: datum.observedAt,
    lastSeenAt: datum.observedAt,
    firstRunId: datum.origin.runId,
    lastRunId: datum.origin.runId,
    firstPublishedAt: datum.publishedAt,
    firstSourceUpdatedAt: datum.sourceUpdatedAt,
    firstDedupKey,
    firstDedupFingerprint: deriveDedupFingerprint({
      identity: datum.identity,
      content: datum.content,
      revision: 1,
      review: null,
    }),
    revision: 1,
    contentHash: hashIngestionJson(projectSignificantContent(datum.content)),
    changedAt: null,
    lastSourceDateChangeAt: null,
    changeFields: [],
    availability: {
      state: 'unknown',
      reason: 'unchecked',
      checkedAt: null,
      providerCheckedAt: null,
    },
    lastStatusAttemptAt: null,
    statusPendingReason: null,
    deleteAt: instant(Date.parse(datum.observedAt) + 7 * 86_400_000),
    duplicate: null,
    review: null,
    noveltyEvidence: { pair: null, bucketPending: false },
  });
}

export function applied(
  record: IngestedVacancy,
  providerUtc = startUtc + 500,
  receiptUtc = providerUtc + 100,
): SourceRankingAuthority {
  return {
    member: {
      identity: record.identity,
      revision: record.revision,
      contentHash: record.contentHash,
      provenance: hashIngestionJson(observation(record)),
      policyRevision: record.origin.policyRevision,
    },
    state: 'active',
    providerCheckedAt: instant(providerUtc),
    receivedAt: instant(receiptUtc),
  };
}
