import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema } from '../screening.ts';
import {
  compareScreeningText,
  employmentModeSchema,
  isScreeningData,
  screeningCountry,
  screeningId,
  workModeSchema,
} from './candidate-profile.ts';
import {
  distinctEvidenceCount,
  evidenceContext,
  explicitWorkCountries,
  groundScreeningClaims,
  modelScreeningResultSchema,
  screeningClaimArrays,
  screeningEvidenceRefSchema,
  withinClaimLimits,
} from './evidence.ts';
import {
  boundObservation,
  recognizesScreeningBasis,
  screeningBasisIdentitySchema,
} from './input.ts';

import type { VacancyObservation } from '../ingestion/observation.ts';
import type { ScreeningOutcome } from '../screening.ts';
import type {
  Country,
  EmploymentMode,
  Id,
  Result,
  WorkMode,
} from './candidate-profile.ts';
import type {
  EligibilityClaim,
  EvidenceRef,
  LanguageClaim,
  ReasonClaim,
  RequirementClaim,
} from './evidence.ts';
import type { ScreeningBasisIdentityV1, ScreeningBasisV1 } from './input.ts';

export interface CountryAlternatives {
  kind: 'eligible_work_country';
  allowed: readonly Country[];
  source: readonly Country[];
}
export interface WorkAlternatives {
  kind: 'allowed_work_arrangement';
  allowed: readonly WorkMode[];
  source: readonly WorkMode[];
}
export interface EmploymentAlternatives {
  kind: 'allowed_employment_arrangement';
  allowed: readonly EmploymentMode[];
  source: readonly EmploymentMode[];
}
export interface HardConflictProof {
  ruleVersion: 1;
  constraintId: Id;
  exclusive: true;
  alternatives: CountryAlternatives | WorkAlternatives | EmploymentAlternatives;
  evidence: readonly EvidenceRef[];
}
export interface ScreeningDecisionV1 {
  contractVersion: 1;
  basis: ScreeningBasisIdentityV1;
  outcome: ScreeningOutcome;
  evidenceVerification:
    'typed_hard_conflict' | 'source_grounded_interpretation';
  rationale:
    'proved_hard_conflict' | 'supported_direction' | 'grounded_uncertainty';
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  hardConflict: HardConflictProof | null;
}

const alternativesSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('eligible_work_country'),
      allowed: z.array(screeningCountry).min(1).max(16),
      source: z.array(screeningCountry).min(1).max(64),
    }),
    z.strictObject({
      kind: z.literal('allowed_work_arrangement'),
      allowed: z.array(workModeSchema).min(1).max(3),
      source: z.array(workModeSchema).min(1).max(3),
    }),
    z.strictObject({
      kind: z.literal('allowed_employment_arrangement'),
      allowed: z.array(employmentModeSchema).min(1).max(4),
      source: z.array(employmentModeSchema).min(1).max(4),
    }),
  ])
  .refine(({ allowed, source }) => {
    const values = [...allowed, ...source];
    return new Set(values).size === values.length;
  });
const hardConflictSchema = z.strictObject({
  ruleVersion: z.literal(1),
  constraintId: screeningId,
  exclusive: z.literal(true),
  alternatives: alternativesSchema,
  evidence: z
    .array(screeningEvidenceRefSchema)
    .min(1)
    .max(2)
    .refine((evidence) => distinctEvidenceCount(evidence) === evidence.length),
});

const decisionShape = z
  .strictObject({
    contractVersion: z.literal(1),
    basis: screeningBasisIdentitySchema,
    outcome: screeningOutcomeSchema,
    evidenceVerification: z.enum([
      'typed_hard_conflict',
      'source_grounded_interpretation',
    ]),
    rationale: z.enum([
      'proved_hard_conflict',
      'supported_direction',
      'grounded_uncertainty',
    ]),
    ...screeningClaimArrays,
    hardConflict: hardConflictSchema.nullable(),
  })
  .refine((value) => {
    if (
      !withinClaimLimits(value, value.hardConflict) ||
      Buffer.byteLength(canonicalIngestionJson(value)) > 10 * 1024
    ) {
      return false;
    }
    if (value.outcome === 'skip') {
      return (
        value.evidenceVerification === 'typed_hard_conflict' &&
        value.rationale === 'proved_hard_conflict' &&
        value.hardConflict !== null &&
        value.reasons.length +
          value.technical.length +
          value.languages.length +
          value.eligibility.length ===
          0
      );
    }
    if (
      value.evidenceVerification !== 'source_grounded_interpretation' ||
      value.hardConflict !== null
    ) {
      return false;
    }
    if (value.outcome === 'worth_exploring') {
      return (
        value.rationale === 'supported_direction' &&
        value.reasons.some(({ kind }) => kind === 'positive_match')
      );
    }
    return value.rationale === 'grounded_uncertainty';
  });

export const screeningDecisionSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(decisionShape);

function verifiedDecision(
  basis: ScreeningBasisV1,
  proof: HardConflictProof,
): ScreeningDecisionV1 {
  return {
    contractVersion: 1,
    basis: basis.identity,
    outcome: 'skip',
    evidenceVerification: 'typed_hard_conflict',
    rationale: 'proved_hard_conflict',
    reasons: [],
    technical: [],
    languages: [],
    eligibility: [],
    hardConflict: proof,
  };
}

const workLabels = new Map<string, WorkMode>([
  ['remote', 'remote'],
  ['hybrid', 'hybrid'],
  ['onsite', 'onsite'],
]);
const employmentLabels = new Map<string, EmploymentMode>([
  ['full-time', 'full_time'],
  ['part-time', 'part_time'],
  ['freelance', 'freelance'],
  ['b2b', 'contract_b2b'],
]);

function closedOptions<T extends string>(
  match: RegExpExecArray | null,
  labels: ReadonlyMap<string, T>,
): readonly T[] | undefined {
  const [included, excluded] = [match?.[1], match?.[2]].map((list) => {
    return list?.toLowerCase().split(/,\s*|\s+(?:and|or)\s+/u) ?? [];
  });
  if (!included?.length || !excluded?.length) {
    return undefined;
  }
  const mentioned = [...included, ...excluded];
  if (
    new Set(mentioned).size !== labels.size ||
    mentioned.length !== labels.size ||
    mentioned.some((label) => !labels.has(label))
  ) {
    return undefined;
  }
  return included
    .flatMap((label) => labels.get(label) ?? [])
    .sort(compareScreeningText);
}

type SourceRestriction =
  | Pick<CountryAlternatives, 'kind' | 'source'>
  | Pick<WorkAlternatives, 'kind' | 'source'>
  | Pick<EmploymentAlternatives, 'kind' | 'source'>;

function closedRestriction(clause: string): SourceRestriction | undefined {
  const countryClause =
    /^Work is (?:permitted|allowed) only from [^.!?]+\. No other work countries are allowed\.$/iu;
  if (countryClause.test(clause)) {
    const countries = z
      .array(screeningCountry)
      .min(1)
      .max(64)
      .safeParse(
        explicitWorkCountries(clause.slice(0, clause.indexOf('.') + 1)),
      );
    if (
      countries.success &&
      new Set(countries.data).size === countries.data.length
    ) {
      return {
        kind: 'eligible_work_country',
        source: countries.data.sort(compareScreeningText),
      };
    }
    return undefined;
  }
  const work = closedOptions(
    /^This role is ([^.]+) only\. ([^.]+) arrangements are unavailable\.$/iu.exec(
      clause,
    ),
    workLabels,
  );
  if (work) {
    return { kind: 'allowed_work_arrangement', source: work };
  }
  const employment = closedOptions(
    /^The only employment arrangement is ([^.]+)\. ([^.]+) contracts are unavailable\.$/iu.exec(
      clause,
    ),
    employmentLabels,
  );
  if (employment) {
    return { kind: 'allowed_employment_arrangement', source: employment };
  }
  return undefined;
}

function consistentRestriction(
  restriction: SourceRestriction,
  facts: VacancyObservation['content'],
): boolean {
  const { workLocation, employmentTypes } = facts;
  if (restriction.kind === 'eligible_work_country') {
    return (
      workLocation.kind !== 'worldwide' &&
      (workLocation.kind !== 'countries' ||
        workLocation.values.every((code) => restriction.source.includes(code)))
    );
  }
  if (restriction.kind === 'allowed_work_arrangement') {
    return (
      workLocation.kind !== 'worldwide' || restriction.source.includes('remote')
    );
  }
  return (
    employmentTypes === null ||
    employmentTypes.every((label) => {
      const mode = employmentLabels.get(label.toLowerCase());
      return mode !== undefined && restriction.source.includes(mode);
    })
  );
}

function closedContext(basis: ScreeningBasisV1) {
  const { coverage, segments } = basis.input.vacancy;
  const facts = boundObservation(basis)?.content;
  if (coverage !== 'full_as_supplied' || !facts) {
    return undefined;
  }
  const {
    workLocation,
    locationText,
    requiredLanguages,
    contractualEligibility,
    employmentTypes,
  } = facts;
  if (
    locationText !== null ||
    workLocation.kind === 'wording' ||
    requiredLanguages.kind === 'stated' ||
    contractualEligibility.kind === 'stated' ||
    (workLocation.kind === 'countries' &&
      workLocation.values.some(
        (code) => !screeningCountry.safeParse(code).success,
      )) ||
    employmentTypes?.some((label) => !employmentLabels.has(label.toLowerCase()))
  ) {
    return undefined;
  }

  const assertions = new Map<
    SourceRestriction['kind'],
    {
      restriction: SourceRestriction;
      ref: EvidenceRef;
    }
  >();
  for (const { field, segmentId, text } of segments) {
    if (field === 'title') {
      // Only a generic heading carries no role or eligibility assertion.
      if (!/^(?:vacancy|job opening|job vacancy)$/iu.test(text.trim())) {
        return undefined;
      }
      continue;
    }
    const quote = text.trim();
    const restriction = closedRestriction(quote);
    const ref = { field, segmentId, quote };
    if (
      !restriction ||
      !consistentRestriction(restriction, facts) ||
      !screeningEvidenceRefSchema.safeParse(ref).success
    ) {
      return undefined;
    }
    const previous = assertions.get(restriction.kind);
    if (!previous) {
      assertions.set(restriction.kind, { restriction, ref });
    } else if (
      canonicalIngestionJson(previous.restriction.source) !==
      canonicalIngestionJson(restriction.source)
    ) {
      return undefined;
    }
  }
  return assertions;
}

export function deterministicConflict(
  basis: ScreeningBasisV1,
  proposed?: { constraintId: Id; evidence: readonly EvidenceRef[] },
): ScreeningDecisionV1 | undefined {
  const rules = basis.input.profile.hardConstraints;
  if (rules.length === 0) {
    return undefined;
  }
  const context = closedContext(basis);
  if (!context) {
    return undefined;
  }
  for (const rule of rules) {
    const assertion = context.get(rule.kind);
    if (!assertion) {
      continue;
    }
    const { restriction, ref } = assertion;
    const proof = hardConflictSchema.safeParse({
      ruleVersion: 1,
      constraintId: rule.id,
      exclusive: true,
      alternatives: {
        ...restriction,
        allowed:
          rule.kind === 'eligible_work_country' ? rule.countries : rule.modes,
      },
      evidence: [ref],
    });
    if (!proof.success) {
      continue;
    }
    if (
      proposed &&
      (proposed.constraintId !== rule.id ||
        !proposed.evidence.some(
          (candidate) =>
            candidate.field === ref.field &&
            candidate.segmentId === ref.segmentId &&
            candidate.quote === ref.quote,
        ) ||
        proposed.evidence.some(
          (candidate) => !evidenceContext(basis, candidate),
        ))
    ) {
      return undefined;
    }
    return verifiedDecision(basis, proof.data);
  }
  return undefined;
}

export function validateScreeningDecision(
  basis: ScreeningBasisV1,
  modelResult: unknown,
): Result<ScreeningDecisionV1> {
  if (!recognizesScreeningBasis(basis)) {
    return {
      kind: 'unresolved',
      problem: { code: 'binding_mismatch', field: 'evidence' },
    };
  }
  const parsed = modelScreeningResultSchema.safeParse(modelResult);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'schema_violation', field: 'response' },
    };
  }
  if (parsed.data.proposedConflict) {
    const conflict = deterministicConflict(basis, parsed.data.proposedConflict);
    if (conflict) {
      return { kind: 'ok', value: conflict };
    }
  }
  const grounded = groundScreeningClaims(basis, parsed.data);
  const positive =
    parsed.data.outcome === 'worth_exploring' &&
    grounded.reasons.some(({ kind }) => kind === 'positive_match');
  const decision: ScreeningDecisionV1 = {
    contractVersion: 1,
    basis: basis.identity,
    outcome: positive ? 'worth_exploring' : 'maybe',
    rationale: positive ? 'supported_direction' : 'grounded_uncertainty',
    evidenceVerification: 'source_grounded_interpretation',
    ...grounded,
    hardConflict: null,
  };
  if (!screeningDecisionSchema.safeParse(decision).success) {
    return {
      kind: 'unresolved',
      problem: { code: 'projection_too_large', field: 'evidence' },
    };
  }
  return { kind: 'ok', value: decision };
}
