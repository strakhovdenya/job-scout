import { z } from 'zod';
import {
  availabilityEvidenceSchema,
  statusPendingReasonSchema,
  type AvailabilityEvidence,
  type StatusPendingReason,
} from './availability.ts';
import { hashIngestionJson } from './canonical-json.ts';
import {
  projectSignificantContent,
  significantChangeFields,
} from './duplicate-inputs.ts';
import {
  vacancyObservationSchema,
  type VacancyContent,
  type VacancyObservation,
} from './observation.ts';
import {
  noveltyEvidenceSchema,
  type NoveltyEvidence,
} from './novelty-evidence.ts';
import type { Hash, Instant, UUID } from './run-contracts.ts';
import { instantSchema } from './values.ts';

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
  availability: AvailabilityEvidence;
  lastStatusAttemptAt: Instant | null;
  statusPendingReason: StatusPendingReason | null;
  deleteAt: Instant;
  duplicate: null;
  noveltyEvidence: NoveltyEvidence;
  review: null;
};

const hash = z.string().regex(/^[a-f0-9]{64}$/u);

export const ingestedVacancySchema = z
  .strictObject({
    ...vacancyObservationSchema.shape,
    diagnostics: z
      .array(
        z.enum([
          ...vacancyObservationSchema.shape.diagnostics.element.options,
          'older_source_version',
          'source_version_conflict',
        ]),
      )
      .max(16),
    firstSeenAt: instantSchema,
    lastSeenAt: instantSchema,
    firstRunId: z.uuid(),
    lastRunId: z.uuid(),
    firstPublishedAt: instantSchema.nullable(),
    firstSourceUpdatedAt: instantSchema.nullable(),
    firstDedupKey: hash,
    firstDedupFingerprint: z.string().regex(/^v1:[a-f0-9]{64}$/u),
    lastSourceDateChangeAt: instantSchema.nullable(),
    revision: z.int().positive(),
    contentHash: hash,
    changedAt: instantSchema.nullable(),
    changeFields: z.array(z.enum(significantChangeFields)),
    availability: availabilityEvidenceSchema,
    lastStatusAttemptAt: instantSchema.nullable(),
    statusPendingReason: statusPendingReasonSchema.nullable(),
    deleteAt: instantSchema,
    duplicate: z.null(),
    noveltyEvidence: noveltyEvidenceSchema,
    review: z.null(),
  })
  .refine((record) => {
    const { firstSeenAt, lastSeenAt, observedAt, changedAt, changeFields } =
      record;
    const canonicalFields = significantChangeFields.filter((field) =>
      changeFields.includes(field),
    );
    return (
      firstSeenAt <= observedAt &&
      observedAt <= lastSeenAt &&
      Date.parse(record.deleteAt) === Date.parse(observedAt) + 7 * 86_400_000 &&
      (record.revision === 1
        ? changedAt === null && changeFields.length === 0
        : changedAt !== null &&
          changedAt >= firstSeenAt &&
          changedAt <= observedAt &&
          changeFields.length > 0) &&
      changeFields.length === canonicalFields.length &&
      changeFields.every((field, index) => field === canonicalFields[index]) &&
      record.contentHash ===
        hashIngestionJson(projectSignificantContent(record.content)) &&
      Buffer.byteLength(JSON.stringify(record)) <= 160 * 1024
    );
  }, 'Inconsistent ingested vacancy');
