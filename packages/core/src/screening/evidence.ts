import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema } from '../screening.ts';
import {
  assignedScreeningCountries,
  isScreeningData,
  safeScreeningText,
  screeningId,
  screeningText,
} from './candidate-profile.ts';
import {
  sourceWordingSchema,
  timezoneValueSchema,
  workLocationValueSchema,
} from './input.ts';

import type { ScreeningOutcome } from '../screening.ts';
import type { Id, Text } from './candidate-profile.ts';
import type {
  CompactDirection,
  ScreeningBasisV1,
  SourceWording,
  TimezoneValue,
  WorkLocationValue,
} from './input.ts';

export interface EvidenceRef {
  field: 'title' | 'description' | 'source_fact';
  segmentId: Id;
  quote: string;
}
export type Requirement = 'required' | 'preferred' | 'unspecified';
export type Polarity = 'affirmed' | 'negated';
export type RequirementRole = 'responsibility' | 'qualification' | 'context';
export interface ReasonClaim {
  kind: 'positive_match' | 'uncertainty' | 'constraint' | 'consideration';
  directionId: Id | null;
  summary: Text;
  evidence: readonly EvidenceRef[];
}
export interface RequirementClaim {
  technology: Text;
  role: RequirementRole;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
}
export interface LanguageClaim {
  language: Text;
  level: Text | null;
  wording: Text;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
}
export type EligibilityClaim = (
  | { kind: 'work_location'; value: WorkLocationValue }
  | { kind: 'timezone'; value: TimezoneValue }
  | { kind: 'contractual_eligibility'; value: SourceWording }
) & { evidence: readonly EvidenceRef[] };
export interface HardConflictClaim {
  constraintId: Id;
  evidence: readonly EvidenceRef[];
}
export interface ModelScreeningResultV1 {
  outcome: ScreeningOutcome;
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  proposedConflict: HardConflictClaim | null;
}

const rawMarkup = /<\/?(?:a|img|script|div|p|span|br|iframe|style)\b[^>]*>/iu;
const quoteSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (quote) =>
      !quote.includes('\r') &&
      safeScreeningText(quote, true) &&
      !rawMarkup.test(quote) &&
      Buffer.byteLength(quote) <= 256 &&
      Array.from(quote).length <= 256,
  );

export const screeningEvidenceRefSchema = z.strictObject({
  field: z.enum(['title', 'description', 'source_fact']),
  segmentId: screeningId,
  quote: quoteSchema,
});
const claimEvidence = z.array(screeningEvidenceRefSchema).min(1).max(2);
const claimText = screeningText.refine((value) => !rawMarkup.test(value));
const requirementSchema = z.enum(['required', 'preferred', 'unspecified']);
const polaritySchema = z.enum(['affirmed', 'negated']);

export const screeningReasonClaimSchema = z
  .strictObject({
    kind: z.enum([
      'positive_match',
      'uncertainty',
      'constraint',
      'consideration',
    ]),
    directionId: screeningId.nullable(),
    summary: claimText,
    evidence: claimEvidence,
  })
  .refine(
    ({ kind, directionId }) =>
      (kind === 'positive_match') === (directionId !== null),
  );

export const screeningRequirementClaimSchema = z.strictObject({
  technology: claimText,
  role: z.enum(['responsibility', 'qualification', 'context']),
  polarity: polaritySchema,
  requirement: requirementSchema,
  evidence: claimEvidence,
});

export const screeningLanguageClaimSchema = z.strictObject({
  language: claimText,
  level: claimText.nullable(),
  wording: claimText,
  polarity: polaritySchema,
  requirement: requirementSchema,
  evidence: claimEvidence,
});

export const screeningEligibilityClaimSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('work_location'),
    value: workLocationValueSchema,
    evidence: claimEvidence,
  }),
  z.strictObject({
    kind: z.literal('timezone'),
    value: timezoneValueSchema,
    evidence: claimEvidence,
  }),
  z.strictObject({
    kind: z.literal('contractual_eligibility'),
    value: sourceWordingSchema,
    evidence: claimEvidence,
  }),
]);
const proposedConflictSchema = z.strictObject({
  constraintId: screeningId,
  evidence: claimEvidence,
});

export const screeningClaimArrays = {
  reasons: z.array(screeningReasonClaimSchema).max(6),
  technical: z.array(screeningRequirementClaimSchema).max(16),
  languages: z.array(screeningLanguageClaimSchema).max(16),
  eligibility: z.array(screeningEligibilityClaimSchema).max(16),
};

export function distinctEvidenceCount(
  evidence: readonly EvidenceRef[],
): number {
  return new Set(evidence.map(canonicalIngestionJson)).size;
}

export function withinClaimLimits(
  value: Pick<
    ModelScreeningResultV1,
    'reasons' | 'technical' | 'languages' | 'eligibility'
  >,
  conflict: HardConflictClaim | null,
): boolean {
  const claims: { evidence: readonly EvidenceRef[] }[] = [
    ...value.reasons,
    ...value.technical,
    ...value.languages,
    ...value.eligibility,
  ];
  if (conflict) {
    claims.push(conflict);
  }
  return (
    claims.length <= 16 &&
    distinctEvidenceCount(claims.flatMap(({ evidence }) => evidence)) <= 12
  );
}

export const modelScreeningWireShape = z
  .strictObject({
    outcome: screeningOutcomeSchema,
    ...screeningClaimArrays,
    proposedConflict: proposedConflictSchema.nullable(),
  })
  .refine((value) => {
    return (
      (value.outcome === 'skip' || value.proposedConflict === null) &&
      withinClaimLimits(value, value.proposedConflict)
    );
  });

export const modelScreeningResultSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(modelScreeningWireShape);

export function evidenceContext(
  basis: ScreeningBasisV1,
  ref: EvidenceRef,
): string | undefined {
  const { facts, segments } = basis.input.vacancy;
  if (ref.field !== 'source_fact') {
    const text = segments.find((segment) => {
      return segment.field === ref.field && segment.segmentId === ref.segmentId;
    })?.text;
    if (text?.includes(ref.quote)) {
      return text;
    }
    return undefined;
  }
  const fact = facts.find(({ segmentId }) => segmentId === ref.segmentId);
  const value = fact?.value;
  if (value === undefined || value === null) {
    return undefined;
  }
  let quote = canonicalIngestionJson(value);
  if ('kind' in value) {
    if (value.kind === 'unknown') {
      return undefined;
    }
    if ('text' in value) {
      quote = value.text;
    } else if ('code' in value) {
      quote = canonicalIngestionJson(value.code);
    }
  }
  return quote === ref.quote ? quote : undefined;
}

export function containsTerm(text: string, value: string): boolean {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(
    '(?<![\\p{L}\\p{N}])' + literal + '(?![\\p{L}\\p{N}])',
    'iu',
  ).test(text);
}

const affirmativeDuty =
  /\b(?:build|develop|write|design|implement|maintain|create|integrate|automate|transform|deliver|configure|test|operate)\b/iu;
const contextOnly =
  /\b(?:documentation|mentioned|sample|example|is written in|appears in)\b/iu;
const negativeDuty =
  /\b(?:no|not|never|without)\b[^.!?]{0,40}\b(?:build|develop|write|design|implement|maintain|create|integrate|automate|transform|deliver|configure|test|operate)\b/iu;

export function supportsDuty(text: string): boolean {
  return (
    affirmativeDuty.test(text) &&
    !contextOnly.test(text) &&
    !negativeDuty.test(text)
  );
}

export function supportsDirection(
  text: string,
  direction: CompactDirection,
): boolean {
  return (
    supportsDuty(text) &&
    [
      ...direction.technologyAliases,
      ...direction.contextTerms,
      ...direction.responsibilities,
    ].some((term) => containsTerm(text, term))
  );
}

function supportsPositiveReason(
  basis: ScreeningBasisV1,
  quote: string,
  direction: CompactDirection,
): boolean {
  if (supportsDirection(quote, direction)) {
    return true;
  }
  const meaning = requirementIn(quote);
  if (
    meaning.polarity === 'affirmed' &&
    meaning.requirement !== 'unspecified' &&
    !contextOnly.test(quote) &&
    direction.technologyAliases.some((term) => containsTerm(quote, term))
  ) {
    return true;
  }
  const { experience, transferableSkills } = basis.input.profile;
  return (
    supportsDuty(quote) &&
    transferableSkills.some((skill) => {
      return (
        containsTerm(quote, skill.label) &&
        experience.some((entry) => {
          return (
            skill.experienceIds.includes(entry.id) &&
            entry.technologies.some((term) =>
              direction.technologyAliases.includes(term),
            )
          );
        })
      );
    })
  );
}

function isUnambiguous(context: string, quote: string): boolean {
  const start = context.indexOf(quote);
  return (
    start !== -1 &&
    !context.includes(quote, start + quote.length) &&
    !/\b(?:sample|example|hypothetical|contradicts)\b/iu.test(context)
  );
}

function requirementIn(text: string): {
  requirement: Requirement;
  polarity: Polarity;
} {
  if (/\b(?:preferred|desirable|nice to have|a plus)\b/iu.test(text)) {
    return { requirement: 'preferred', polarity: 'affirmed' };
  }
  if (
    /\b(?:does not require|not (?:a )?requirement|not required|no requirement)\b/iu.test(
      text,
    )
  ) {
    return { requirement: 'required', polarity: 'negated' };
  }
  if (/\b(?:required|require[sd]?|mandatory|must)\b/iu.test(text)) {
    return { requirement: 'required', polarity: 'affirmed' };
  }
  return { requirement: 'unspecified', polarity: 'affirmed' };
}

function supportsTechnicalClaim(
  basis: ScreeningBasisV1,
  claim: RequirementClaim,
): boolean {
  return claim.evidence.every((ref) => {
    const context = evidenceContext(basis, ref);
    if (
      ref.field !== 'description' ||
      !context ||
      !isUnambiguous(context, ref.quote) ||
      !containsTerm(ref.quote, claim.technology)
    ) {
      return false;
    }
    const meaning = requirementIn(ref.quote);
    if (
      claim.requirement !== meaning.requirement ||
      claim.polarity !== meaning.polarity
    ) {
      return false;
    }
    if (claim.role === 'qualification') {
      return (
        meaning.requirement !== 'unspecified' && !contextOnly.test(ref.quote)
      );
    }
    if (claim.role === 'responsibility') {
      return (
        supportsDuty(ref.quote) &&
        !/\b(?:experience|qualification|proficiency)\b/iu.test(ref.quote)
      );
    }
    return meaning.requirement === 'unspecified' && contextOnly.test(ref.quote);
  });
}

function supportsLanguageClaim(
  basis: ScreeningBasisV1,
  claim: LanguageClaim,
): boolean {
  return claim.evidence.every((ref) => {
    const context = evidenceContext(basis, ref);
    if (
      !context ||
      !isUnambiguous(context, ref.quote) ||
      !(
        ref.field === 'description' ||
        (ref.field === 'source_fact' && ref.segmentId === 'required-languages')
      ) ||
      /\b(?:announcement|posting|job ad)\s+(?:is\s+)?(?:written|published)\b/iu.test(
        ref.quote,
      ) ||
      !containsTerm(ref.quote, claim.language) ||
      !ref.quote.includes(claim.wording) ||
      (claim.level !== null && !containsTerm(ref.quote, claim.level))
    ) {
      return false;
    }
    const meaning = requirementIn(claim.wording);
    if (
      meaning.requirement !== claim.requirement ||
      meaning.polarity !== claim.polarity
    ) {
      return false;
    }
    return !basis.input.vacancy.segments.some((segment) => {
      if (segment.field !== 'description') {
        return false;
      }
      return segment.text.split(/(?<=[.!?])\s+/u).some((sentence) => {
        if (
          sentence.includes(ref.quote) ||
          !containsTerm(sentence, claim.language) ||
          contextOnly.test(sentence)
        ) {
          return false;
        }
        const other = requirementIn(sentence);
        return (
          other.requirement !== 'unspecified' &&
          (other.requirement !== meaning.requirement ||
            other.polarity !== meaning.polarity)
        );
      });
    });
  });
}

const regionNames = new Intl.DisplayNames('en', {
  type: 'region',
  fallback: 'none',
});
const regionCodes = new Map(
  Array.from(assignedScreeningCountries, (code) => [
    regionNames.of(code)?.toLowerCase(),
    code,
  ]),
);

function countryCodeForName(name: string): string | undefined {
  const cleaned = name.trim();
  if (assignedScreeningCountries.has(cleaned)) {
    return cleaned;
  }
  return regionCodes.get(cleaned.toLowerCase());
}

function sameValues<T>(first: readonly T[], second: readonly T[]): boolean {
  return (
    first.length === second.length &&
    new Set(first).size === first.length &&
    new Set(second).size === second.length &&
    first.every((value) => second.includes(value))
  );
}

export function explicitWorkCountries(
  text: string,
): readonly (string | undefined)[] | undefined {
  const match =
    /\bwork is (?:allowed|permitted) (?:only )?from ([^.!?]+)[.!?]/iu.exec(
      text,
    );
  return match?.[1]?.split(/,\s*|\s+(?:and|or)\s+/iu).map(countryCodeForName);
}

function supportsEligibilityClaim(
  basis: ScreeningBasisV1,
  claim: EligibilityClaim,
): boolean {
  return claim.evidence.every((ref) => {
    const context = evidenceContext(basis, ref);
    if (!context || !isUnambiguous(context, ref.quote)) {
      return false;
    }
    const fact = basis.input.vacancy.facts.find(
      ({ kind }) => kind === claim.kind,
    );
    if (ref.field === 'source_fact') {
      return (
        fact?.segmentId === ref.segmentId &&
        canonicalIngestionJson(fact.value) ===
          canonicalIngestionJson(claim.value)
      );
    }
    if (ref.field !== 'description') {
      return false;
    }
    if (claim.value.kind === 'unknown') {
      return /\b(?:not stated|unspecified|unknown)\b/iu.test(ref.quote);
    }
    if (claim.kind === 'work_location') {
      if (claim.value.kind === 'countries') {
        const values = explicitWorkCountries(ref.quote);
        const source = basis.input.vacancy.facts.find(
          (fact) => fact.kind === 'work_location',
        );
        return (
          values !== undefined &&
          sameValues(values, claim.value.values) &&
          (source?.value.kind !== 'countries' ||
            sameValues(values, source.value.values))
        );
      }
      if (claim.value.kind === 'worldwide') {
        return (
          /\b(?:work|remote)\b[^.!?]*\bworldwide\b/iu.test(ref.quote) &&
          !/\b(?:not|except|unless|may)\b/iu.test(ref.quote)
        );
      }
      return (
        claim.value.text === ref.quote &&
        /\b(?:work|workers|working)\b/iu.test(ref.quote)
      );
    }
    if (claim.kind === 'timezone') {
      if (claim.value.kind === 'unrestricted') {
        return /\b(?:no time.?zone restriction|all time.?zones)\b/iu.test(
          ref.quote,
        );
      }
      const offsets = Array.from(
        ref.quote.matchAll(/\bUTC([+-][0-9]{1,2})(?::([0-9]{2}))?/giu),
        (item) => {
          const hour = Number(item[1]);
          const fraction = Number(item[2] ?? 0) / 60;
          return hour < 0 ? hour - fraction : hour + fraction;
        },
      );
      return (
        /\b(?:collaboration|time.?zone|hours|overlap)\b/iu.test(ref.quote) &&
        sameValues(offsets, claim.value.hours)
      );
    }
    return (
      claim.value.text === ref.quote &&
      /\b(?:contract|employment arrangement)\b/iu.test(ref.quote) &&
      /\b(?:offered|offers|available|requires|required)\b/iu.test(ref.quote)
    );
  });
}

export function groundScreeningClaims(
  basis: ScreeningBasisV1,
  model: ModelScreeningResultV1,
) {
  const { primary, additional } = basis.input.profile.directions;
  const directions = [...primary, ...additional];
  return {
    reasons: model.reasons.filter((reason) => {
      const direction = directions.find(({ id }) => id === reason.directionId);
      return reason.evidence.every((ref) => {
        const context = evidenceContext(basis, ref);
        if (!context || !isUnambiguous(context, ref.quote)) {
          return false;
        }
        if (reason.kind !== 'positive_match') {
          return true;
        }
        return (
          direction !== undefined &&
          ref.field === 'description' &&
          supportsPositiveReason(basis, ref.quote, direction)
        );
      });
    }),
    technical: model.technical.filter((claim) =>
      supportsTechnicalClaim(basis, claim),
    ),
    languages: model.languages.filter((claim) =>
      supportsLanguageClaim(basis, claim),
    ),
    eligibility: model.eligibility.filter((claim) =>
      supportsEligibilityClaim(basis, claim),
    ),
  };
}
