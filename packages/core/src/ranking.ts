import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalIngestionJson } from './ingestion/canonical-json.ts';
import { vacancyObservationSchema } from './ingestion/observation.ts';
import { renderRankingProfile } from './ranking-profile.ts';
import {
  candidateProfileIdentitySchema,
  isScreeningData,
  safeScreeningText,
  screeningHash,
  screeningInt,
  type CandidateProfileIdentityV1,
  type Result,
} from './screening/candidate-profile.ts';
import {
  containsPrivateText,
  freezeScreeningData,
  prepareScreeningBasis,
  type CompactProfileV1,
  type ScreeningVacancyInputV1,
} from './screening/input.ts';

export const rankingVersion = 'ranking-v1';
export const rankingPins = Object.freeze({
  instruction: 'early-m3-ranking-v1',
  instructionSha256:
    '30d9b64a9af199ee4faf6f7a07409fe947d14e8de5e1807439f3c15d01faec80',
  renderer: 'ranking-profile-text-v1',
  wire: 'ranking-singleton-wire-v1',
  serializer: 'ranking-groq-json-v1',
  verifier: 'ranking-response-verifier-v1',
  compatibility: 'ranking-exact-compatibility-v1',
} as const);

export const rankingOwnership = {
  datasetId: z.uuid(),
  campaignId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u),
  caseId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u),
};
export const rankingVacancySchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(
    z.strictObject({
      ...rankingOwnership,
      observation: vacancyObservationSchema,
      revision: screeningInt.min(1),
    }),
  );

export const rankingInputIdentitySchema = z.strictObject({
  ...rankingOwnership,
  revision: screeningInt.min(1),
  provenance: screeningHash,
  profile: candidateProfileIdentitySchema,
  projectionVersion: z.literal(rankingPins.renderer),
  inputSha256: screeningHash,
});

export const rankingAnalysisIdentitySchema = rankingInputIdentitySchema.extend({
  instructionVersion: z.literal(rankingPins.instruction),
  instructionSha256: z.literal(rankingPins.instructionSha256),
  wireVersion: z.literal(rankingPins.wire),
  serializerVersion: z.literal(rankingPins.serializer),
  verifierVersion: z.literal(rankingPins.verifier),
  compatibilityVersion: z.literal(rankingPins.compatibility),
  descriptorSha256: screeningHash,
});

const credentialText =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gsk_[\w-]{20,}|sk-(?:proj-)?[\w-]{20,}|AIza[\w-]{30,})\b|\b(?:api[ _-]?key|access[ _-]?token|password)\s*[:=]\s*\S+/iu;

export function safeRankingContent(text: string): boolean {
  return !containsPrivateText(text) && !credentialText.test(text);
}

export const rankingScoreSchema = z.int().min(0).max(100);
export const rankingReasonSchema = z
  .string()
  .refine(
    (value) =>
      Buffer.byteLength(value, 'utf8') <= 512 &&
      value.trim().length > 0 &&
      safeScreeningText(value) &&
      !/[\u2028\u2029]/u.test(value) &&
      safeRankingContent(value),
  );
export const rankingResultSchema = z.strictObject({
  id: z.literal('p1'),
  score: rankingScoreSchema,
  reason: rankingReasonSchema,
});

export const rankingInputContributionLimit = 40_960;

export function rankingInputContribution(text: string): number {
  return (
    Buffer.byteLength(
      canonicalIngestionJson({ marker: 0, rankingInputText: text }),
      'utf8',
    ) - Buffer.byteLength('{"marker":0}')
  );
}

const preparedInputs = new WeakSet<RankingInputV1>();

export function recognizesRankingInput(input: RankingInputV1): boolean {
  return preparedInputs.has(input);
}

export interface RankingVacancyV1 extends ScreeningVacancyInputV1 {
  readonly datasetId: string;
  readonly campaignId: string;
  readonly caseId: string;
}

export interface RankingInputIdentityV1 {
  readonly datasetId: string;
  readonly campaignId: string;
  readonly caseId: string;
  readonly revision: number;
  readonly provenance: string;
  readonly profile: CandidateProfileIdentityV1;
  readonly projectionVersion: 'ranking-profile-text-v1';
  readonly inputSha256: string;
}

export interface RankingInputV1 {
  readonly schemaVersion: 'ranking-v1';
  readonly identity: RankingInputIdentityV1;
  readonly rankingInputText: string;
}

export interface RankingResultV1 {
  readonly id: 'p1';
  readonly score: number;
  readonly reason: string;
}

export interface RankingObservationV1 {
  readonly expectedId: 'p1';
  readonly attributable: boolean;
  readonly rawScore: number | null;
  readonly result: RankingResultV1 | null;
  readonly reason?: string;
  readonly disposition: 'valid' | 'invalid_response';
}

export interface RankingAnalysisIdentityV1 extends RankingInputIdentityV1 {
  readonly instructionVersion: 'early-m3-ranking-v1';
  readonly instructionSha256: typeof rankingPins.instructionSha256;
  readonly wireVersion: 'ranking-singleton-wire-v1';
  readonly serializerVersion: 'ranking-groq-json-v1';
  readonly verifierVersion: 'ranking-response-verifier-v1';
  readonly compatibilityVersion: 'ranking-exact-compatibility-v1';
  readonly descriptorSha256: string;
}

export function prepareRankingInputV1(
  profile: unknown,
  vacancy: unknown,
): Result<RankingInputV1> {
  const parsed = rankingVacancySchema.safeParse(vacancy);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_vacancy', field: 'vacancy' },
    };
  }
  const { datasetId, campaignId, caseId, observation, revision } = parsed.data;
  const prepared = prepareScreeningBasis(profile, { observation, revision });
  if (prepared.kind === 'unresolved') {
    return prepared;
  }
  const { identity, input } = prepared.value;
  const rendered = renderRankingProfile(input.profile);
  if (
    !safeRankingContent(rendered) ||
    !safeRankingContent(canonicalIngestionJson(input.vacancy))
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'unsafe_input', field: 'vacancy.content' },
    };
  }
  const rankingInputText = canonicalIngestionJson({
    profile: rendered,
    profileRefs: rankingProfileRefs(input.profile),
    vacancies: [{ ...input.vacancy, id: 'p1' }],
  });
  if (
    rankingInputContribution(rankingInputText) > rankingInputContributionLimit
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'projection_too_large', field: 'request' },
    };
  }
  const value = freezeScreeningData<RankingInputV1>({
    schemaVersion: rankingVersion,
    identity: {
      datasetId,
      campaignId,
      caseId,
      revision,
      provenance: identity.observationHash,
      profile: identity.profile,
      projectionVersion: rankingPins.renderer,
      inputSha256: createHash('sha256')
        .update(rankingInputText, 'utf8')
        .digest('hex'),
    },
    rankingInputText,
  });
  preparedInputs.add(value);
  return { kind: 'ok', value };
}

function rankingProfileRefs(profile: CompactProfileV1): string[] {
  return [
    ...[...profile.directions.primary, ...profile.directions.additional].map(
      ({ id }) => 'direction:' + id,
    ),
    ...profile.experience.map(({ id }) => 'experience:' + id),
    ...profile.transferableSkills.map(
      (_, index) => 'skill:' + String(index + 1),
    ),
    ...profile.hardConstraints.map(({ id }) => 'rule:' + id),
  ];
}
