import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  canonicalIngestionJson,
  hashIngestionJson,
} from './ingestion/canonical-json.ts';
import {
  candidateProfileIdentitySchema,
  safeScreeningText,
  screeningHash,
  screeningInt,
  type Result,
} from './screening/candidate-profile.ts';
import {
  freezeScreeningData,
  prepareScreeningBasis,
  projectScreeningVacancy,
  redactTelephoneNumbers,
  screeningProjectedVacancySchema,
  type ScreeningTextSegment,
} from './screening/input.ts';
import {
  rankingInputContribution,
  rankingInputContributionLimit,
  rankingOwnership,
  rankingVacancySchema,
  safeRankingContent,
} from './ranking.ts';
import type { VacancyObservation } from './ingestion/observation.ts';
import { rankingDecisionsTemplate } from './ranking-decisions-template.ts';
import { renderRankingProfile } from './ranking-profile.ts';

export const rankingDecisionsVersion = 'ranking-gemini-decisions-v1';
export const rankingDecisionsModel = 'gemini-decision-2';
export const rankingDecisionsAuthority = 'generativelanguage.googleapis.com';
export const rankingDecisionsPath = '/v1beta/decisions';
export const rankingDecisionsEndpoint =
  'https://' + rankingDecisionsAuthority + rankingDecisionsPath;
export const rankingDecisionsPins = Object.freeze({
  renderer: 'ranking-profile-text-v1',
  projection: 'ranking-decisions-input-v1',
  template: 'ranking-decision-2-variant-b-v1',
  templateSha256:
    '591e1a11c03e974a5cf60b63cd29afe27adc821c8742aacca41bb29352804759',
  serializer: 'ranking-decisions-json-v1',
  verifier: 'ranking-decisions-verifier-v1',
  compatibility: 'ranking-decisions-compatibility-v1',
} as const);

export const rankingDecisionsPinFields = {
  renderer: z.literal(rankingDecisionsPins.renderer),
  projection: z.literal(rankingDecisionsPins.projection),
  template: z.literal(rankingDecisionsPins.template),
  templateSha256: z.literal(rankingDecisionsPins.templateSha256),
  serializer: z.literal(rankingDecisionsPins.serializer),
  verifier: z.literal(rankingDecisionsPins.verifier),
  compatibility: z.literal(rankingDecisionsPins.compatibility),
};
export const rankingDecisionsMeterFields = {
  providerProjectId: z.string().regex(/^[a-z][a-z0-9-]{0,127}$/u),
  model: z.literal(rankingDecisionsModel),
  endpoint: z.literal(rankingDecisionsEndpoint),
};
export const rankingDecisionsMeterBindingSchema = z.strictObject(
  rankingDecisionsMeterFields,
);
export const rankingDecisionsAnalysisIdentitySchema = z.strictObject({
  ...rankingOwnership,
  revision: screeningInt.min(1),
  profile: candidateProfileIdentitySchema,
  provenance: screeningHash,
  inputSha256: screeningHash,
  spanMapSha256: screeningHash,
  ...rankingDecisionsPinFields,
  ...rankingDecisionsMeterFields,
});
export type RankingDecisionsIdentity = z.output<
  typeof rankingDecisionsAnalysisIdentitySchema
>;
export type RankingDecisionsMeterBinding = z.output<
  typeof rankingDecisionsMeterBindingSchema
>;

export const rankingDecisionsSpanFields = {
  segment: z.int().min(1).max(256),
  start: z.int().min(0).max(65_535),
  end: z.int().min(1).max(65_536),
};
export const rankingDecisionsSpanSchema = z.tuple([
  rankingDecisionsSpanFields.segment,
  rankingDecisionsSpanFields.start,
  rankingDecisionsSpanFields.end,
]);
export const rankingDecisionsSpanMapSchema = rankingDecisionsSpanSchema
  .array()
  .min(1)
  .max(254);
export type RankingDecisionsSpan = z.output<typeof rankingDecisionsSpanSchema>;
export type RankingDecisionsSpanMap = z.output<
  typeof rankingDecisionsSpanMapSchema
>;

const projectedInputSchema = z.strictObject({
  profile: z
    .string()
    .min(1)
    .refine(
      (text) =>
        safeScreeningText(text, true) &&
        !/[\r\ufeff]/u.test(text) &&
        safeRankingContent(text),
    ),
  vacancies: z.tuple([
    screeningProjectedVacancySchema.safeExtend({ id: z.literal('p1') }),
  ]),
});
const sentence = new Intl.Segmenter('en', { granularity: 'sentence' });

function descriptionSpans(
  segments: readonly ScreeningTextSegment[],
): RankingDecisionsSpanMap | null {
  const spans: RankingDecisionsSpanMap = [];
  for (const [segmentIndex, segment] of segments.entries()) {
    if (segment.field !== 'description') {
      continue;
    }
    for (const part of sentence.segment(segment.text)) {
      const text = part.segment.trim();
      if (!text) {
        continue;
      }
      if (spans.length === 254 || !safeRankingContent(text)) {
        return null;
      }
      const start =
        part.index + part.segment.length - part.segment.trimStart().length;
      spans.push([segmentIndex, start, start + text.length]);
    }
  }
  return spans.length ? spans : null;
}

function readDecisionsInput(text: string, spanMap: RankingDecisionsSpanMap) {
  if (
    !text.isWellFormed() ||
    rankingInputContribution(text) > rankingInputContributionLimit
  ) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = projectedInputSchema.safeParse(value);
  if (!parsed.success || canonicalIngestionJson(parsed.data) !== text) {
    return null;
  }
  const { segments } = parsed.data.vacancies[0];
  if (!safeRankingContent(canonicalIngestionJson(parsed.data.vacancies))) {
    return null;
  }
  const expected = descriptionSpans(segments);
  if (!expected || JSON.stringify(expected) !== JSON.stringify(spanMap)) {
    return null;
  }
  return parsed.data;
}

export function readRankingDecisionsProjection(
  text: string,
  spanMap: RankingDecisionsSpanMap,
) {
  return readDecisionsInput(text, spanMap)?.vacancies[0].segments ?? null;
}

export function matchesRankingDecisionsVacancy(
  content: VacancyObservation['content'],
  text: string,
  spanMap: RankingDecisionsSpanMap,
): boolean {
  const projected = projectScreeningVacancy(content);
  const parsed = readDecisionsInput(text, spanMap);
  return (
    projected.kind === 'ok' &&
    parsed !== null &&
    canonicalIngestionJson(parsed.vacancies[0]) ===
      canonicalIngestionJson({ ...projected.value, id: 'p1' })
  );
}

export interface RankingDecisionsInputV1 {
  readonly schemaVersion: typeof rankingDecisionsVersion;
  readonly rankingInputText: string;
  readonly spanMap: RankingDecisionsSpanMap;
  readonly identity: Pick<
    RankingDecisionsIdentity,
    | 'datasetId'
    | 'campaignId'
    | 'caseId'
    | 'revision'
    | 'profile'
    | 'provenance'
    | 'inputSha256'
    | 'spanMapSha256'
  > & { readonly projectionVersion: typeof rankingDecisionsPins.projection };
}

const prepared = new WeakSet<RankingDecisionsInputV1>();

export function recognizesRankingDecisionsInput(
  input: RankingDecisionsInputV1,
) {
  return prepared.has(input);
}

export function rankingDecisionsSha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function prepareRankingDecisionsInputV1(
  profile: unknown,
  vacancy: unknown,
): Result<RankingDecisionsInputV1> {
  const parsed = rankingVacancySchema.safeParse(vacancy);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_vacancy', field: 'vacancy' },
    };
  }
  const { datasetId, campaignId, caseId, observation, revision } = parsed.data;
  const originalBasis = prepareScreeningBasis(profile, {
    observation,
    revision,
  });
  const redactedObservation =
    originalBasis.kind === 'ok' || observation.content.description.text === null
      ? observation
      : {
          ...observation,
          content: {
            ...observation.content,
            description: {
              ...observation.content.description,
              text: redactTelephoneNumbers(
                observation.content.description.text,
              ),
            },
          },
        };
  const basis =
    originalBasis.kind === 'ok'
      ? originalBasis
      : prepareScreeningBasis(profile, {
          observation: redactedObservation,
          revision,
        });
  if (basis.kind !== 'ok') {
    return basis;
  }
  const { identity, input } = basis.value;
  const rendered = renderRankingProfile(input.profile);
  const redactedVacancy = {
    ...input.vacancy,
    segments: input.vacancy.segments.map((segment) => ({
      ...segment,
      text: redactTelephoneNumbers(segment.text),
    })),
  };
  const spanMap = descriptionSpans(redactedVacancy.segments);
  if (
    !spanMap ||
    !safeRankingContent(rendered) ||
    !safeRankingContent(canonicalIngestionJson(redactedVacancy))
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'unsafe_input', field: 'vacancy.content' },
    };
  }
  const rankingInputText = canonicalIngestionJson({
    profile: rendered,
    vacancies: [{ ...redactedVacancy, id: 'p1' }],
  });
  if (
    rankingInputContribution(rankingInputText) > rankingInputContributionLimit
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'projection_too_large', field: 'request' },
    };
  }
  const value = freezeScreeningData<RankingDecisionsInputV1>({
    schemaVersion: rankingDecisionsVersion,
    rankingInputText,
    spanMap,
    identity: {
      datasetId,
      campaignId,
      caseId,
      revision,
      profile: identity.profile,
      provenance: identity.observationHash,
      projectionVersion: rankingDecisionsPins.projection,
      inputSha256: rankingDecisionsSha256(rankingInputText),
      spanMapSha256: hashIngestionJson(spanMap),
    },
  });
  prepared.add(value);
  return { kind: 'ok', value };
}

export const rankingDecisionsRawScoreSchema = z.number().min(0).max(5);
export const rankingDecisionsResultSchema = z
  .strictObject({
    id: z.literal('p1'),
    rawScore: rankingDecisionsRawScoreSchema,
    priority: z.number().min(0).max(100),
    technical: z.enum(
      Object.keys(rankingDecisionsTemplate['p1-technical'].criteria),
    ),
    eligibility: z.enum(
      Object.keys(rankingDecisionsTemplate['p1-eligibility'].criteria),
    ),
    reason: z.enum(Object.keys(rankingDecisionsTemplate['p1-reason'].criteria)),
    excerpt: z.union([
      z.strictObject({ choice: z.literal('insufficient') }),
      z.strictObject({
        choice: z
          .string()
          .regex(
            /^sentence_(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4])$/u,
          ),
        span: rankingDecisionsSpanSchema,
      }),
    ]),
  })
  .refine(({ priority, rawScore }) => priority === rawScore * 20);
export type RankingDecisionsResult = z.output<
  typeof rankingDecisionsResultSchema
>;
