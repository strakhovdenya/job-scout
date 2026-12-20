import {
  deriveDedupFingerprint,
  deriveDuplicateKey,
  deriveRecordId,
  hashIngestionJson,
  ingestedVacancySchema,
  projectSignificantContent,
  vacancyObservationSchema,
  type IngestedVacancy,
  type SourceHealth,
  type VacancyObservation,
} from '@job-scout/core';
import type { FixtureSourceAuthority } from '@job-scout/firestore';
import {
  observedAt,
  policyRevision,
  runId,
} from '../../../ingestion/test-fixtures/jobicy-feed/settings.ts';
import { datasetId, example } from '../ranking-decisions/campaign.ts';

export { observedAt, runId };
export const epoch = Date.parse(observedAt);
export const hour = 3_600_000;

export function instant(offsetMs: number) {
  return new Date(epoch + offsetMs).toISOString();
}

export function observation(
  externalId: string,
  patch: Partial<VacancyObservation['content']> = {},
) {
  return vacancyObservationSchema.parse({
    ...example.vacancy.observation,
    identity: {
      source: 'jobicy',
      externalId,
      recordId: deriveRecordId('jobicy', externalId),
    },
    origin: {
      ...example.vacancy.observation.origin,
      runId,
      policyRevision,
    },
    observedAt,
    publishedAt: instant(-2 * hour),
    sourceUpdatedAt: instant(-hour),
    expiresAt: null,
    content: { ...example.vacancy.observation.content, ...patch },
  });
}

export function unchecked(externalId: string): IngestedVacancy {
  const record = observation(externalId);
  return ingestedVacancySchema.parse({
    ...record,
    firstSeenAt: observedAt,
    lastSeenAt: observedAt,
    firstRunId: runId,
    lastRunId: runId,
    firstPublishedAt: record.publishedAt,
    firstSourceUpdatedAt: record.sourceUpdatedAt,
    firstDedupKey: deriveDuplicateKey(record.content),
    firstDedupFingerprint: deriveDedupFingerprint({
      identity: record.identity,
      content: record.content,
      revision: 1,
      review: null,
    }),
    lastSourceDateChangeAt: null,
    revision: 1,
    changedAt: null,
    changeFields: [],
    contentHash: hashIngestionJson(projectSignificantContent(record.content)),
    availability: {
      state: 'unknown',
      reason: 'unchecked',
      checkedAt: null,
      providerCheckedAt: null,
    },
    lastStatusAttemptAt: null,
    statusPendingReason: null,
    deleteAt: instant(7 * 24 * hour),
    duplicate: null,
    noveltyEvidence: { pair: null, bucketPending: false },
    review: null,
  });
}

export function applied(vacancy: IngestedVacancy, checked = observedAt) {
  return {
    member: {
      datasetId,
      identity: vacancy.identity,
      revision: vacancy.revision,
      contentHash: vacancy.contentHash,
      policyRevision: vacancy.origin.policyRevision,
    },
    permission: 'controlled_offline',
    state: 'active',
    providerCheckedAt: checked,
    receivedAt: checked,
  } satisfies FixtureSourceAuthority;
}

const idle = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastUsefulPartialAt: null,
  consecutiveFailures: 0,
  lastErrorClass: null,
  retryNotBefore: null,
};

export const clearHealth: SourceHealth = {
  source: 'jobicy',
  collection: { ...idle, retryNotBefore: instant(25 * hour) },
  status: idle,
  consecutiveOperationalFailures: 0,
  blockedReason: null,
  suspensionReason: null,
  retryReceiptUncertain: null,
  statusApplication: { batch: null, recoveryRequired: false },
};
