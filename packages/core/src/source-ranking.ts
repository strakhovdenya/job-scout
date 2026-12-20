import { z } from 'zod';
import { hashIngestionJson } from './ingestion/canonical-json.ts';
import type { IngestedVacancy } from './ingestion/ingested-vacancy.ts';
import {
  sourceIdentitySchema,
  deriveRecordId,
  vacancyObservationSchema,
} from './ingestion/observation.ts';
import {
  ingestionUuidSchema,
  type SourceHealth,
} from './ingestion/run-contracts.ts';
import { instantSchema } from './ingestion/values.ts';
import { screeningRequestDigestSchema } from './screening/quota.ts';
import type { RankingDecisionsIdentity } from './ranking-decisions.ts';

export const sourceRankingLimit = 300;
export const sourceRankingCampaign = 'fixture-jobicy-source-ranking';
const hour = 3_600_000;

export function sourceRankingCompatibility(identity: RankingDecisionsIdentity) {
  const {
    provenance: _provenance,
    revision: _revision,
    ...compatible
  } = identity;
  return hashIngestionJson(compatible);
}

export const sourceRankingMemberSchema = z.strictObject({
  datasetId: ingestionUuidSchema,
  identity: sourceIdentitySchema,
  revision: z.int().positive(),
  contentHash: screeningRequestDigestSchema,
  policyRevision: z.string().min(1).max(128),
});

export const fixtureSourceAuthoritySchema = z.strictObject({
  member: sourceRankingMemberSchema,
  permission: z.literal('controlled_offline'),
  state: z.enum(['active', 'pending', 'withdrawn', 'unavailable', 'purged']),
  providerCheckedAt: instantSchema,
  receivedAt: instantSchema,
});

export const fixtureSourceAuthorityRecordSchema = z.strictObject({
  evidence: fixtureSourceAuthoritySchema,
  policyFingerprint: screeningRequestDigestSchema.nullable(),
});

export type SourceRankingMember = z.output<typeof sourceRankingMemberSchema>;
export type FixtureSourceAuthority = z.output<
  typeof fixtureSourceAuthoritySchema
>;

export function sourceRankingMember(
  datasetId: string,
  vacancy: IngestedVacancy,
): SourceRankingMember {
  return {
    datasetId,
    identity: vacancy.identity,
    revision: vacancy.revision,
    contentHash: vacancy.contentHash,
    policyRevision: vacancy.origin.policyRevision,
  };
}

export function sourceRankingObservation(vacancy: IngestedVacancy) {
  const {
    identity,
    origin,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    content,
  } = vacancy;
  return vacancyObservationSchema.parse({
    identity,
    origin,
    observedAt,
    publishedAt,
    sourceUpdatedAt,
    expiresAt,
    content,
    diagnostics: [],
  });
}

export function sourceRankingRetention(vacancy: IngestedVacancy): number {
  return Math.min(
    Date.parse(vacancy.firstSeenAt) + 72 * hour,
    Date.parse(vacancy.deleteAt),
    vacancy.expiresAt === null ? Infinity : Date.parse(vacancy.expiresAt),
  );
}

export function permitsSourceRanking(
  datasetId: string,
  vacancy: IngestedVacancy,
  health: SourceHealth,
  authority: FixtureSourceAuthority | null,
  utc: number,
): authority is FixtureSourceAuthority {
  if (
    vacancy.identity.source !== 'jobicy' ||
    vacancy.identity.recordId !==
      deriveRecordId('jobicy', vacancy.identity.externalId) ||
    health.source !== 'jobicy' ||
    health.blockedReason !== null ||
    health.suspensionReason !== null ||
    health.retryReceiptUncertain !== null ||
    health.statusApplication.recoveryRequired ||
    health.statusApplication.batch !== null ||
    authority?.state !== 'active' ||
    utc >= sourceRankingRetention(vacancy)
  ) {
    return false;
  }
  const provider = Date.parse(authority.providerCheckedAt);
  const receipt = Date.parse(authority.receivedAt);
  return (
    provider <= receipt &&
    receipt <= utc &&
    utc < provider + 24 * hour &&
    hashIngestionJson(authority.member) ===
      hashIngestionJson(sourceRankingMember(datasetId, vacancy))
  );
}

export const sourceRankingSlotSchema = z.strictObject({
  workKey: screeningRequestDigestSchema,
  applicability: sourceRankingMemberSchema,
  proofs: z.array(screeningRequestDigestSchema).max(13),
  acquisitions: z.array(screeningRequestDigestSchema).max(5),
  acceptedProof: screeningRequestDigestSchema.optional(),
});
export const sourceInventorySchema = z.strictObject({
  current: sourceRankingSlotSchema,
  predecessor: sourceRankingSlotSchema.nullable(),
  expiresAt: z.int().nonnegative(),
  erasing: z
    .strictObject({
      due: z.boolean(),
      paths: z
        .array(
          z
            .string()
            .regex(
              /^screening(?:Work|Attempts|Operations|SourceAuthority)\/[a-f0-9-]+$/u,
            ),
        )
        .max(47),
    })
    .optional(),
});
export type SourceRankingSlot = z.output<typeof sourceRankingSlotSchema>;
