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
  return new RegExp(
    '(?<![\\p{L}\\p{N}])' + escapeTerm(value) + '(?![\\p{L}\\p{N}])',
    'iu',
  ).test(text);
}

function escapeTerm(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const affirmativeDuty =
  /^(?:You (?:will )?)?(?:build|develop|write|design|implement|maintain|create|integrate|automate|transform|deliver|configure|test|operate)\b/iu;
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
    !/\b(?:sample|example|hypothetical|contradicts|no longer|is false|was withdrawn)\b/iu.test(
      context,
    ) &&
    (context === quote ||
      context.split(/(?<=[.!?])\s+/u).some((sentence) => {
        return sentence === quote || sentence.replace(/[.!?]$/u, '') === quote;
      }))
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
      const technology = escapeTerm(claim.technology);
      const qualification = new RegExp(
        '^(?:(?:' +
          technology +
          '(?: (?:experience|certification|proficiency))?|Experience with ' +
          technology +
          ') is (?:required|preferred|mandatory|desirable|not required)(?: and is not required)?|This role does not require ' +
          technology +
          ')[.!?]?$',
        'iu',
      );
      return (
        meaning.requirement !== 'unspecified' &&
        qualification.test(ref.quote) &&
        !contextOnly.test(ref.quote)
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
    const statement = new RegExp(
      '^' +
        escapeTerm(claim.language) +
        '(?: (A1|A2|B1|B2|C1|C2))? is (?:not required|required|preferred|mandatory|desirable)[.!?]?$',
      'iu',
    ).exec(ref.quote);
    if (
      !statement ||
      (claim.level !== null &&
        claim.level.toUpperCase() !== statement[1]?.toUpperCase())
    ) {
      return false;
    }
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
    /^work is (?:allowed|permitted) (?:only )?from ([^.!?]+)[.!?]?$/iu.exec(
      text,
    );
  return match?.[1]?.split(/,\s*|\s+(?:and|or)\s+/iu).map(countryCodeForName);
}

const worldwide =
  /^(?:remote )?work is (?:allowed|permitted|available) worldwide[.!?]?$/iu;
const unrestrictedTimezone =
  /^(?:there is no time.?zone restriction|all time.?zones are accepted)[.!?]?$/iu;
const offeredContract =
  /^(?:this (?:position|role) offers an? [\w -]+ contract|(?:the|an?) [\w -]+ contract is (?:offered|available))[.!?]?$/iu;

function explicitTimezoneOffsets(text: string): number[] | undefined {
  if (
    !/^(?:(?:the|our) )?(?:collaboration (?:window|hours)|time zone) (?:overlaps?|is|use) UTC[+-]\d{1,2}(?::[0-5]\d)?(?: (?:and|or) UTC[+-]\d{1,2}(?::[0-5]\d)?)*[.!?]?$/iu.test(
      text,
    )
  ) {
    return undefined;
  }
  return Array.from(
    text.matchAll(/\bUTC([+-])([0-9]{1,2})(?::([0-9]{2}))?/giu),
    (item) => {
      const value = Number(item[2]) + Number(item[3] ?? 0) / 60;
      return item[1] === '-' ? -value : value;
    },
  );
}

function contradictsEligibility(
  sentence: string,
  claim: EligibilityClaim,
): boolean {
  if (claim.kind === 'work_location') {
    const values = explicitWorkCountries(sentence);
    if (claim.value.kind === 'countries') {
      return (
        worldwide.test(sentence) ||
        (values !== undefined && !sameValues(values, claim.value.values))
      );
    }
    return claim.value.kind === 'worldwide' && values !== undefined;
  }
  if (claim.kind === 'timezone') {
    const offsets = explicitTimezoneOffsets(sentence);
    if (claim.value.kind === 'offsets') {
      return (
        unrestrictedTimezone.test(sentence) ||
        (offsets !== undefined && !sameValues(offsets, claim.value.hours))
      );
    }
    return claim.value.kind === 'unrestricted' && offsets !== undefined;
  }
  return (
    claim.value.kind === 'stated' &&
    offeredContract.test(sentence) &&
    sentence.replace(/[.!?]$/u, '').toLowerCase() !==
      claim.value.text.replace(/[.!?]$/u, '').toLowerCase()
  );
}

function supportsEligibilityClaim(
  basis: ScreeningBasisV1,
  claim: EligibilityClaim,
): boolean {
  if (
    basis.input.vacancy.segments.some((segment) => {
      return (
        segment.field === 'description' &&
        segment.text
          .split(/(?<=[.!?])\s+/u)
          .some((sentence) => contradictsEligibility(sentence, claim))
      );
    })
  ) {
    return false;
  }
  const fact = basis.input.vacancy.facts.find(
    ({ kind }) => kind === claim.kind,
  );
  return claim.evidence.every((ref) => {
    const context = evidenceContext(basis, ref);
    if (!context || !isUnambiguous(context, ref.quote)) {
      return false;
    }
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
            sameValues(values, source.value.values)) &&
          source?.value.kind !== 'worldwide'
        );
      }
      if (claim.value.kind === 'worldwide') {
        return (
          worldwide.test(ref.quote) &&
          basis.input.vacancy.facts.find(
            (entry) => entry.kind === 'work_location',
          )?.value.kind !== 'countries'
        );
      }
      return (
        claim.value.text === ref.quote &&
        /^work is (?:allowed|permitted) from /iu.test(ref.quote)
      );
    }
    if (claim.kind === 'timezone') {
      const source = basis.input.vacancy.facts.find(
        (entry) => entry.kind === 'timezone',
      );
      if (claim.value.kind === 'unrestricted') {
        return (
          unrestrictedTimezone.test(ref.quote) &&
          source?.value.kind !== 'offsets'
        );
      }
      const offsets = explicitTimezoneOffsets(ref.quote);
      return (
        offsets !== undefined &&
        sameValues(offsets, claim.value.hours) &&
        source?.value.kind !== 'unrestricted' &&
        (source?.value.kind !== 'offsets' ||
          sameValues(offsets, source.value.hours))
      );
    }
    const source = basis.input.vacancy.facts.find(
      (entry) => entry.kind === 'contractual_eligibility',
    );
    return (
      claim.value.text === ref.quote &&
      offeredContract.test(ref.quote) &&
      (source?.value.kind !== 'stated' ||
        !contradictsEligibility(source.value.text, claim))
    );
  });
}

function groundedSummary(reason: ReasonClaim): boolean {
  if (reason.kind !== 'positive_match') {
    return /^(?:material )?(?:role|eligibility|vacancy|work)(?: (?:or|and) (?:role|eligibility|vacancy|work))? details (?:remain unclear|remain unspecified|are unknown)\.?$/iu.test(
      reason.summary,
    );
  }
  const phrase =
    /^(?:the vacancy states )?matching ([\p{L}\p{N} .+#-]+) (?:work|duties|responsibilities|qualifications)\.?$/iu.exec(
      reason.summary,
    )?.[1];
  if (!phrase) {
    return false;
  }
  const words = (text: string) =>
    text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const stem = (word: string) => word.replace(/s$/u, '');
  const described = new Set(
    reason.evidence.flatMap(({ quote }) => words(quote).map(stem)),
  );
  return words(phrase).every(
    (word) => word === 'development' || described.has(stem(word)),
  );
}

export function groundScreeningClaims(
  basis: ScreeningBasisV1,
  model: ModelScreeningResultV1,
) {
  const { primary, additional } = basis.input.profile.directions;
  const directions = [...primary, ...additional];
  return {
    reasons: model.reasons.filter((reason) => {
      if (!groundedSummary(reason)) {
        return false;
      }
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
