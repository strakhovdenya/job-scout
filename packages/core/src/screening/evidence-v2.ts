import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import {
  containsTerm,
  evidenceContext,
  explicitTimezoneOffsets,
  explicitWorkCountries,
  isUnambiguous,
  offeredContract,
  sameValues,
  unrestrictedTimezone,
  worldwide,
} from './evidence.ts';

import type {
  EligibilityClaim,
  EvidenceRef,
  LanguageClaim,
} from './evidence.ts';
import type { ScreeningBasisV1 } from './input.ts';

export function hasExactEvidence(
  basis: ScreeningBasisV1,
  evidence: readonly EvidenceRef[],
): boolean {
  return evidence.every((ref) => evidenceContext(basis, ref) !== undefined);
}

type LanguageRequirement = Pick<LanguageClaim, 'requirement' | 'polarity'>;

function languageSubject({ language, level }: LanguageClaim): string {
  return (level === null ? language : language + ' ' + level).toLowerCase();
}

function explicitLanguageRequirement(
  text: string,
  subject: string,
  requiredLanguageField = false,
): LanguageRequirement | undefined {
  if (text.toLowerCase() === subject) {
    return {
      requirement: requiredLanguageField ? 'required' : 'unspecified',
      polarity: 'affirmed',
    };
  }
  const statement =
    /^(.*?) is (not )?(required|mandatory|preferred|optional)(?: for ([\p{L}\p{N} -]+))?[.!?]?$/iu.exec(
      text,
    );
  if (
    statement?.[1]?.toLowerCase() !== subject ||
    (statement[4] && /\b(?:and|or|but|if|unless)\b/iu.test(statement[4]))
  ) {
    return undefined;
  }
  const modifier = statement[3]?.toLowerCase();
  if (modifier === 'optional' && statement[2]) {
    return undefined;
  }
  return {
    requirement: modifier === 'preferred' ? 'preferred' : 'required',
    polarity: statement[2] || modifier === 'optional' ? 'negated' : 'affirmed',
  };
}

function sameLanguageRequirement(
  fact: LanguageRequirement | undefined,
  claim: LanguageClaim,
): boolean {
  return (
    fact?.requirement === claim.requirement && fact.polarity === claim.polarity
  );
}

export function acceptsLanguageClaim(
  basis: ScreeningBasisV1,
  claim: LanguageClaim,
): boolean {
  const { wording, language, level, requirement, polarity } = claim;
  if (
    !containsTerm(wording, language) ||
    (level !== null && !containsTerm(wording, level))
  ) {
    return false;
  }
  const subject = languageSubject(claim);
  const normalized = basis.input.vacancy.facts.find(
    ({ kind }) => kind === 'required_languages',
  );
  if (
    normalized?.kind === 'required_languages' &&
    normalized.value.kind === 'stated'
  ) {
    const fact = explicitLanguageRequirement(
      normalized.value.text,
      subject,
      true,
    );
    if (fact?.requirement === requirement && fact.polarity !== polarity) {
      return false;
    }
  }
  return claim.evidence.some((ref) => {
    const { field, segmentId, quote } = ref;
    const requiredLanguageField =
      field === 'source_fact' && segmentId === 'required-languages';
    if (
      (field !== 'description' && !requiredLanguageField) ||
      !quote.includes(wording)
    ) {
      return false;
    }
    const context = evidenceContext(basis, ref);
    return (
      context !== undefined &&
      isUnambiguous(context, quote) &&
      sameLanguageRequirement(
        explicitLanguageRequirement(quote, subject, requiredLanguageField),
        claim,
      )
    );
  });
}

export function acceptsEligibilityClaim(
  basis: ScreeningBasisV1,
  claim: EligibilityClaim,
): boolean {
  if (claim.value.kind === 'unknown') {
    return false;
  }
  const { value } = claim;
  const fact = basis.input.vacancy.facts.find(
    ({ kind }) => kind === claim.kind,
  );
  const source = fact?.value;
  const matchesFact =
    canonicalIngestionJson(source ?? null) === canonicalIngestionJson(value) ||
    (fact?.kind === 'work_location' &&
      fact.value.kind === 'countries' &&
      value.kind === 'countries' &&
      sameValues(fact.value.values, value.values)) ||
    (fact?.kind === 'timezone' &&
      fact.value.kind === 'offsets' &&
      value.kind === 'offsets' &&
      sameValues(fact.value.hours, value.hours));
  if (
    !matchesFact &&
    ((fact?.kind === 'work_location' &&
      (fact.value.kind === 'countries' || fact.value.kind === 'worldwide')) ||
      (fact?.kind === 'timezone' && fact.value.kind !== 'unknown'))
  ) {
    return false;
  }
  return claim.evidence.some((ref) => {
    const { field, segmentId, quote } = ref;
    if (field === 'source_fact') {
      return matchesFact && segmentId === fact?.segmentId;
    }
    const context = evidenceContext(basis, ref);
    if (
      field !== 'description' ||
      context === undefined ||
      !isUnambiguous(context, quote)
    ) {
      return false;
    }
    if ((value.kind === 'wording' || value.kind === 'stated') && matchesFact) {
      return value.text === quote;
    }
    return statesEligibility(quote, value);
  });
}

function statesEligibility(
  text: string,
  value: EligibilityClaim['value'],
): boolean {
  switch (value.kind) {
    case 'countries': {
      const countries = explicitWorkCountries(text);
      return countries !== undefined && sameValues(countries, value.values);
    }
    case 'offsets': {
      const hours = explicitTimezoneOffsets(text);
      return hours !== undefined && sameValues(hours, value.hours);
    }
    case 'worldwide':
      return worldwide.test(text);
    case 'unrestricted':
      return unrestrictedTimezone.test(text);
    case 'wording':
      return (
        value.text === text &&
        /^work is (?:allowed|permitted) from /iu.test(text)
      );
    case 'stated':
      return value.text === text && offeredContract.test(text);
    case 'unknown':
      return false;
  }
}

function sharesEvidence(
  first: readonly EvidenceRef[],
  second: readonly EvidenceRef[],
): boolean {
  return first.some(({ field, segmentId, quote }) =>
    second.some(
      (ref) =>
        ref.field === field &&
        ref.segmentId === segmentId &&
        ref.quote === quote,
    ),
  );
}

function statesLanguageClaim(text: string, claim: LanguageClaim): boolean {
  const subject = languageSubject(claim);
  if (
    sameLanguageRequirement(explicitLanguageRequirement(text, subject), claim)
  ) {
    return true;
  }
  const requiredSubject =
    /^(?:this|the) (?:role|vacancy|position) requires (.*?)[.!?]?$/iu.exec(
      text,
    )?.[1];
  return (
    claim.requirement === 'required' &&
    claim.polarity === 'affirmed' &&
    requiredSubject?.toLowerCase() === subject
  );
}

export function repeatsRejectedFact(
  reason: { summary: string; evidence: readonly EvidenceRef[] },
  languages: readonly LanguageClaim[],
  eligibility: readonly EligibilityClaim[],
): boolean {
  const [assertion = ''] = reason.summary.split(
    /, (?:so|which) |; |(?<=[.!?])\s/u,
    1,
  );
  // Shared cites establish the link only when the explanation directly states the omitted fact.
  return (
    languages.some(
      (claim) =>
        sharesEvidence(reason.evidence, claim.evidence) &&
        statesLanguageClaim(assertion, claim),
    ) ||
    eligibility.some(
      (claim) =>
        sharesEvidence(reason.evidence, claim.evidence) &&
        statesEligibility(assertion, claim.value),
    )
  );
}
