import { z } from 'zod';
import {
  screeningScriptSchema,
  type ScreeningScriptV1,
} from '@job-scout/agent';
import { rankingDecisionsVersion } from '@job-scout/core';
import {
  canonicalIngestionJson,
  hashIngestionJson,
  ingestionInstantSchema,
  isScreeningData,
  projectSignificantContent,
  screeningEligibilityClaimSchema,
  screeningId,
  screeningLanguageClaimSchema,
  screeningOutcomeSchema,
  screeningRequirementClaimSchema,
  screeningScopeProofSchema,
  screeningVacancyInputSchema,
  type EligibilityClaim,
  type Id,
  type Instant,
  type LanguageClaim,
  type RequirementClaim,
  type Result,
  type ScopeProof,
  type ScreeningOutcome,
  type ScreeningVacancyInputV1,
} from '@job-scout/core';

type CatalogCohort = 'held-out' | 'tuning' | 'scope';
export interface CatalogHeader {
  schemaVersion: 1;
  cohort: CatalogCohort;
  revision: Id;
}
export interface EvaluationCase {
  caseId: Id;
  vacancy: ScreeningVacancyInputV1;
  statusEligible: boolean;
  dueAt: Instant;
  eligibleAt: Instant;
}
export type EvaluationInputsV1 = CatalogHeader & {
  asOf: Instant;
  cases: readonly EvaluationCase[];
};
export type EvaluationScriptsV1 = CatalogHeader & {
  cases: readonly { caseId: Id; script: ScreeningScriptV1 }[];
};
export interface TechnicalAnnotation {
  id: Id;
  reference: RequirementClaim;
}
export interface DecisionLabel {
  kind: 'decision';
  caseId: Id;
  outcome: ScreeningOutcome;
  critical: boolean;
  expectedHardRuleId: Id | null;
  measureTechnical: boolean;
  technical: readonly TechnicalAnnotation[];
}
export type ScopeLabel =
  | { kind: 'reference_out_of_scope'; caseId: Id; rule: ScopeProof['rule'] }
  | { kind: 'reference_reviewable'; caseId: Id; critical: boolean };
export type EvaluationLabelsV1 = CatalogHeader & {
  cases: readonly (DecisionLabel | ScopeLabel)[];
};
export type ClaimAdjudication =
  | { actual: RequirementClaim; verdict: 'correct'; annotationId: Id }
  | {
      actual: RequirementClaim;
      verdict: 'incorrect' | 'unsupported' | 'fabricated';
      annotationId: Id | null;
    };
export interface LanguageEligibilityAdjudication<T> {
  actual: T;
  verdict: 'supported' | 'incorrect' | 'unsupported' | 'fabricated';
}
export type EvaluationAdjudicationV1 = CatalogHeader & {
  cases: readonly {
    caseId: Id;
    claims: readonly ClaimAdjudication[];
    languageClaims: readonly LanguageEligibilityAdjudication<LanguageClaim>[];
    eligibilityClaims: readonly LanguageEligibilityAdjudication<EligibilityClaim>[];
  }[];
};
export const cohortSchema = z.enum(['held-out', 'tuning', 'scope']);
export const evaluationCatalogHeader = {
  schemaVersion: z.literal(1),
  cohort: cohortSchema,
  revision: screeningId,
};

export function plainDocument<S extends z.ZodType>(schema: S) {
  return z
    .unknown()
    .refine((value) => isScreeningData(value, 16, true))
    .pipe(schema);
}

export function caseRows<S extends z.ZodType<{ caseId: string }>>(row: S) {
  return z
    .array(row)
    .max(60)
    .refine((rows) => unique(rows.map(({ caseId }) => caseId)));
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function cohortCount(cohort: CatalogCohort, count: number): boolean {
  switch (cohort) {
    case 'held-out':
      return count === 60;
    case 'tuning':
      return count >= 1 && count <= 40;
    case 'scope':
      return count >= 2 && count <= 60;
  }
}

function synthetic(
  { observation }: ScreeningVacancyInputV1,
  testDomain = false,
): boolean {
  const { identity, origin, content } = observation;
  const { destination, applicationEmail, generalContactEmail } =
    content.application;
  return (
    identity.source === 'jobicy' &&
    applicationEmail === null &&
    generalContactEmail === null &&
    [origin.listingUrl, origin.attributionUrl, destination?.url].every(
      (link) => {
        const host = link ? URL.parse(link)?.hostname : undefined;
        return (
          !link ||
          (!!host &&
            (host.endsWith('.example') ||
              (testDomain && host.endsWith('.example.invalid'))))
        );
      },
    )
  );
}

const caseSchema = z.strictObject({
  caseId: screeningId,
  vacancy: screeningVacancyInputSchema.refine((value) => synthetic(value)),
  statusEligible: z.boolean(),
  dueAt: ingestionInstantSchema,
  eligibleAt: ingestionInstantSchema,
});
export const evaluationInputsSchema = plainDocument(
  z
    .strictObject({
      ...evaluationCatalogHeader,
      asOf: ingestionInstantSchema,
      cases: caseRows(caseSchema),
    })
    .refine(({ cohort, asOf, cases }) => {
      return (
        cohortCount(cohort, cases.length) &&
        (cohort !== 'held-out' ||
          cases.every(({ statusEligible, dueAt, eligibleAt, vacancy }) => {
            const expiration = vacancy.observation.expiresAt;
            return (
              statusEligible &&
              dueAt <= asOf &&
              eligibleAt <= asOf &&
              (expiration === null || expiration > asOf)
            );
          })) &&
        unique(cases.map(({ vacancy }) => significantIdentity(vacancy)))
      );
    }),
);

const rankingEvaluationInputs = z.strictObject({
  schemaVersion: z.literal('ranking-v1'),
  cohort: z.literal('synthetic'),
  revision: screeningId,
  asOf: ingestionInstantSchema,
  cases: caseRows(
    z.strictObject({
      caseId: screeningId,
      vacancy: screeningVacancyInputSchema.refine((value) =>
        synthetic(value, true),
      ),
    }),
  ).min(1),
});
export const rankingEvaluationInputsSchema = plainDocument(
  rankingEvaluationInputs,
);
export const decisionsEvaluationInputsSchema = plainDocument(
  rankingEvaluationInputs.extend({
    schemaVersion: z.literal(rankingDecisionsVersion),
  }),
);

export const evaluationScriptsSchema = plainDocument(
  z
    .strictObject({
      ...evaluationCatalogHeader,
      cases: caseRows(
        z.strictObject({ caseId: screeningId, script: screeningScriptSchema }),
      ),
    })
    .refine(({ cohort, cases }) => cohortCount(cohort, cases.length)),
);

const technicalAnnotations = z
  .array(
    z.strictObject({
      id: screeningId,
      reference: screeningRequirementClaimSchema,
    }),
  )
  .max(16)
  .refine((items) => unique(items.map(({ id }) => id)));
const decisionLabelSchema = z.strictObject({
  kind: z.literal('decision'),
  caseId: screeningId,
  outcome: screeningOutcomeSchema,
  critical: z.boolean(),
  expectedHardRuleId: screeningId.nullable(),
  measureTechnical: z.boolean(),
  technical: technicalAnnotations,
});
const labelSchema = z.discriminatedUnion('kind', [
  decisionLabelSchema,
  z.strictObject({
    kind: z.literal('reference_out_of_scope'),
    caseId: screeningId,
    rule: screeningScopeProofSchema.shape.rule,
  }),
  z.strictObject({
    kind: z.literal('reference_reviewable'),
    caseId: screeningId,
    critical: z.boolean(),
  }),
]);
export const evaluationLabelsSchema = plainDocument(
  z
    .strictObject({
      ...evaluationCatalogHeader,
      cases: caseRows(labelSchema),
    })
    .refine(({ cohort, cases }) => {
      if (!cohortCount(cohort, cases.length)) {
        return false;
      }
      if (cohort === 'scope') {
        return (
          cases.every(({ kind }) => kind !== 'decision') &&
          cases.some(({ kind }) => kind === 'reference_reviewable') &&
          cases.some(({ kind }) => kind === 'reference_out_of_scope')
        );
      }
      if (!cases.every((row) => row.kind === 'decision')) {
        return false;
      }
      return (
        cohort !== 'held-out' ||
        screeningOutcomeSchema.options.every(
          (outcome) =>
            cases.filter((row) => row.outcome === outcome).length === 20,
        )
      );
    }),
);

const technicalOpinionSchema = z.discriminatedUnion('verdict', [
  z.strictObject({
    actual: screeningRequirementClaimSchema,
    verdict: z.literal('correct'),
    annotationId: screeningId,
  }),
  z.strictObject({
    actual: screeningRequirementClaimSchema,
    verdict: z.enum(['incorrect', 'unsupported', 'fabricated']),
    annotationId: screeningId.nullable(),
  }),
]);
function uniqueOpinions<T extends z.ZodType<{ actual: unknown }>>(item: T) {
  return z
    .array(item)
    .max(16)
    .refine((claims) =>
      unique(claims.map(({ actual }) => canonicalIngestionJson(actual))),
    );
}
const semanticVerdict = z.enum([
  'supported',
  'incorrect',
  'unsupported',
  'fabricated',
]);
const adjudicationCase = z.strictObject({
  caseId: screeningId,
  claims: uniqueOpinions(technicalOpinionSchema),
  languageClaims: uniqueOpinions(
    z.strictObject({
      actual: screeningLanguageClaimSchema,
      verdict: semanticVerdict,
    }),
  ),
  eligibilityClaims: uniqueOpinions(
    z.strictObject({
      actual: screeningEligibilityClaimSchema,
      verdict: semanticVerdict,
    }),
  ),
});
export const evaluationAdjudicationSchema = plainDocument(
  z
    .strictObject({
      ...evaluationCatalogHeader,
      cases: caseRows(adjudicationCase),
    })
    .refine(({ cohort, cases }) => cohortCount(cohort, cases.length)),
);

export function significantIdentity(vacancy: ScreeningVacancyInputV1): string {
  return hashIngestionJson(
    projectSignificantContent(vacancy.observation.content),
  );
}
export function catalogProblem<T>(): Result<T> {
  return {
    kind: 'unresolved',
    problem: { code: 'invalid_catalog', field: 'catalog' },
  };
}
export function joinedHeader(
  first: CatalogHeader,
  second: CatalogHeader,
): boolean {
  return first.cohort === second.cohort && first.revision === second.revision;
}
export function indexRows<T extends { caseId: string }>(
  rows: readonly T[],
): ReadonlyMap<string, T> {
  return new Map(rows.map((row) => [row.caseId, row]));
}
