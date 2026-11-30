import { z } from 'zod';
import type { VacancyContent, VacancyObservation } from './observation.ts';
import type { NoveltyEvidence } from './novelty-evidence.ts';
import type { Hash, Instant, UUID } from './run-contracts.ts';

export type ChangeField = keyof VacancyContent;

export type IngestedVacancy = Omit<VacancyObservation, 'diagnostics'> & {
  diagnostics: readonly (
    | VacancyObservation['diagnostics'][number]
    | 'older_source_version'
    | 'source_version_conflict'
  )[];
  firstSeenAt: Instant;
  lastSeenAt: Instant;
  firstRunId: UUID;
  lastRunId: UUID;
  firstPublishedAt: Instant | null;
  firstSourceUpdatedAt: Instant | null;
  firstDedupKey: Hash;
  firstDedupFingerprint: string;
  lastSourceDateChangeAt: Instant | null;
  revision: number;
  contentHash: Hash;
  changedAt: Instant | null;
  changeFields: readonly ChangeField[];
  availability: {
    state: 'unknown';
    reason: 'unchecked';
    checkedAt: null;
    providerCheckedAt: null;
  };
  lastStatusAttemptAt: null;
  statusPendingReason: null;
  deleteAt: Instant;
  duplicate: null;
  noveltyEvidence: NoveltyEvidence;
  review: null;
};

export const ingestedVacancySchema = z.custom<IngestedVacancy>(() => {
  throw new Error('ingestedVacancySchema is a test-session scaffold');
});
