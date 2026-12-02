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

type Alternatives = HardConflictProof['alternatives'];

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

function supportsClosedClause(
  basis: ScreeningBasisV1,
  clause: string,
  rule: ScreeningBasisV1['input']['profile']['hardConstraints'][number],
): Alternatives | undefined {
  const { facts } = basis.input.vacancy;
  if (rule.kind === 'eligible_work_country') {
    const rawLocation = boundObservation(basis)?.content.workLocation;
    if (
      rawLocation?.kind === 'countries' &&
      rawLocation.values.some(
        (country) => !screeningCountry.safeParse(country).success,
      )
    ) {
      return undefined;
    }
    if (
      !/^Work is (?:permitted|allowed) only from [^.!?]+\. No other work countries are allowed\.$/iu.test(
        clause,
      )
    ) {
      return undefined;
    }
    const countries = explicitWorkCountries(clause);
    if (
      !countries ||
      countries.some((country) => !screeningCountry.safeParse(country).success)
    ) {
      return undefined;
    }
    const source = countries
      .filter((country): country is string => country !== undefined)
      .sort(compareScreeningText);
    const fact = facts.find((fact) => fact.kind === 'work_location');
    if (
      fact?.value.kind === 'worldwide' ||
      fact?.value.kind === 'wording' ||
      (fact?.value.kind === 'countries' &&
        fact.value.values.some((country) => !source.includes(country)))
    ) {
      return undefined;
    }
    return { kind: rule.kind, allowed: rule.countries, source };
  }
  if (rule.kind === 'allowed_work_arrangement') {
    const match =
      /^This role is ([^.]+) only\. ([^.]+) arrangements are unavailable\.$/iu.exec(
        clause,
      );
    const source = closedOptions(match, workLabels);
    if (!source) {
      return undefined;
    }
    return { kind: rule.kind, allowed: rule.modes, source };
  }
  const match =
    /^The only employment arrangement is ([^.]+)\. ([^.]+) contracts are unavailable\.$/iu.exec(
      clause,
    );
  const source = closedOptions(match, employmentLabels);
  if (!source) {
    return undefined;
  }
  const types = facts.find((fact) => fact.kind === 'employment_types')?.value;
  const sourceSet = new Set(source);
  const terms = facts.find(
    (fact) => fact.kind === 'contractual_eligibility',
  )?.value;
  if (
    types?.some((label) => {
      const mode = employmentLabels.get(label.toLowerCase());
      return mode === undefined || !sourceSet.has(mode);
    }) ||
    terms?.kind === 'stated'
  ) {
    return undefined;
  }
  return { kind: rule.kind, allowed: rule.modes, source };
}

function closedClauses(text: string): string[] {
  return Array.from(
    text.matchAll(
      /(?:Work is (?:permitted|allowed) only from [^.!?]+\. No other work countries are allowed\.|This role is [^.!?]+ only\. [^.!?]+ arrangements are unavailable\.|The only employment arrangement is [^.!?]+\. [^.!?]+ contracts are unavailable\.)/giu,
    ),
    (match) => match[0],
  );
}

const caveat =
  /\b(?:except(?:ion|ions)?|unless|alternativ(?:e|ely|es)|however|may|might|could|accommodat\w*|can be (?:arranged|discussed|based)|subject to|not limited|possibly|potentially|flexibility|sample|example)\b/iu;
const closedClauseStart = {
  eligible_work_country: /^work is/iu,
  allowed_work_arrangement: /^this role is/iu,
  allowed_employment_arrangement: /^the only employment arrangement/iu,
};

export function deterministicConflict(
  basis: ScreeningBasisV1,
  proposed?: { constraintId: Id; evidence: readonly EvidenceRef[] },
): ScreeningDecisionV1 | undefined {
  const { segments, coverage } = basis.input.vacancy;
  if (
    coverage !== 'full_as_supplied' ||
    segments.some(({ text }) => caveat.test(text))
  ) {
    return undefined;
  }
  const descriptions = segments.filter(({ field }) => field === 'description');
  const clauses = descriptions.flatMap(({ segmentId, text }) => {
    return closedClauses(text).map((quote): EvidenceRef => ({
      field: 'description',
      segmentId,
      quote,
    }));
  });
  const remaining = descriptions
    .map(({ text }) => {
      return closedClauses(text).reduce(
        (rest, clause) => rest.replace(clause, ''),
        text,
      );
    })
    .join('\n');
  for (const rule of basis.input.profile.hardConstraints) {
    if (
      (rule.kind === 'eligible_work_country' &&
        /\b(?:work (?:is|from|remotely)|worldwide|work countries|work location|based in|relocation)\b/iu.test(
          remaining,
        )) ||
      (rule.kind === 'allowed_work_arrangement' &&
        /\b(?:remote(?:ly)?|hybrid|onsite|on-site)\b/iu.test(remaining)) ||
      (rule.kind === 'allowed_employment_arrangement' &&
        /\b(?:full-time|part-time|freelance|b2b|contract)\b/iu.test(remaining))
    ) {
      continue;
    }
    const proofs = clauses
      .filter(({ quote }) => closedClauseStart[rule.kind].test(quote))
      .map((ref) => ({
        alternatives: supportsClosedClause(basis, ref.quote, rule),
        ref,
      }));
    const [first, ...others] = proofs;
    const alternatives = first?.alternatives;
    if (
      !first ||
      !alternatives ||
      others.some(
        (other) =>
          other.alternatives === undefined ||
          canonicalIngestionJson(other.alternatives.source) !==
            canonicalIngestionJson(alternatives.source),
      )
    ) {
      continue;
    }
    const { ref } = first;
    const allowed = new Set<string>(alternatives.allowed);
    if (alternatives.source.some((option) => allowed.has(option))) {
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
    const proof: HardConflictProof = {
      ruleVersion: 1,
      constraintId: rule.id,
      exclusive: true,
      alternatives,
      evidence: [ref],
    };
    if (hardConflictSchema.safeParse(proof).success) {
      return verifiedDecision(basis, proof);
    }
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
