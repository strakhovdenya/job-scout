import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import {
  containsTerm,
  evidenceContext,
  explicitTimezoneOffsets,
  explicitWorkCountries,
  isUnambiguous,
  offeredContract,
  requirementIn,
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
  return claim.evidence.some((ref) => {
    const { field, segmentId, quote } = ref;
    if (
      !(
        field === 'description' ||
        (field === 'source_fact' && segmentId === 'required-languages')
      ) ||
      !quote.includes(wording)
    ) {
      return false;
    }
    const context = evidenceContext(basis, ref);
    const stated = requirementIn(quote);
    const sourceRequirement =
      field === 'source_fact' && stated.requirement === 'unspecified'
        ? 'required'
        : stated.requirement;
    return (
      context !== undefined &&
      isUnambiguous(context, quote) &&
      sourceRequirement === requirement &&
      stated.polarity === polarity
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
    switch (value.kind) {
      case 'countries': {
        const countries = explicitWorkCountries(quote);
        return countries !== undefined && sameValues(countries, value.values);
      }
      case 'offsets': {
        const hours = explicitTimezoneOffsets(quote);
        return hours !== undefined && sameValues(hours, value.hours);
      }
      case 'worldwide':
        return worldwide.test(quote);
      case 'unrestricted':
        return unrestrictedTimezone.test(quote);
      case 'wording':
        return (
          value.text === quote &&
          (matchesFact || /^work is (?:allowed|permitted) from /iu.test(quote))
        );
      case 'stated':
        return (
          value.text === quote && (matchesFact || offeredContract.test(quote))
        );
    }
  });
}
