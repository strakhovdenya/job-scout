import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import {
  containsTerm,
  explicitWorkCountries,
  sameValues,
  supportsDuty,
  worldwide,
} from './evidence.ts';
import type {
  ScreeningCriticalClaimV3,
  ScreeningTechnicalClaimV3,
  EvidenceV3,
} from './decision-contracts-v3.ts';
import type { ScreeningContextV3 } from './input-v3.ts';

type Vacancy = ScreeningContextV3['vacancies'][number];

export function resolveEvidenceV3(
  vacancy: Vacancy,
  ref: string,
): EvidenceV3 | undefined {
  const segment = vacancy.segments.find(({ segmentId }) => segmentId === ref);
  const fact = vacancy.facts.find(({ segmentId }) => segmentId === ref);
  let quote = segment?.text;
  if (fact && fact.value !== null) {
    const { value } = fact;
    if (!('kind' in value)) {
      if (value.length > 0) {
        quote = canonicalIngestionJson(value);
      }
    } else if (value.kind !== 'unknown') {
      quote = 'text' in value ? value.text : canonicalIngestionJson(value);
    }
  }
  if (quote && Buffer.byteLength(quote, 'utf8') <= 256) {
    return { ref, quote };
  }
  return undefined;
}

const regionNames = new Intl.DisplayNames('en', { type: 'region' });
const languageNames = new Intl.DisplayNames('en', {
  type: 'language',
  fallback: 'none',
});
const qualification =
  /\b(?:if|unless|except(?:ion)?|alternativ\w*|subject to|depending on|may also|otherwise)\b/iu;
const qualifiedAvailability = /\b(?:only|after|before|not|never|no)\b/iu;
const availability =
  /\b(?:also|eligible|allowed|permitted|available|excluded|restricted)\b/iu;
const workCountryWording =
  /\b(?:work from|countr(?:y|ies)|jurisdiction|based in|relocation)\b/iu;

function normalizedClause(text: string): string {
  return text
    .trim()
    .replace(/[.!?]$/u, '')
    .toLowerCase();
}

function modalityStatement(text: string) {
  return /^(.+?) is (required|mandatory|preferred|not required|optional)$/u.exec(
    normalizedClause(text),
  );
}

function requirementModality(modality: string): string {
  switch (modality) {
    case 'mandatory':
      return 'required';
    case 'optional':
    case 'not required':
      return 'not_required';
    default:
      return modality;
  }
}

function verifyLanguage(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
  text: string,
): boolean {
  const tag = claim.values[0];
  if (
    !tag ||
    (!claim.ref.startsWith('d-') && claim.ref !== 'required-languages')
  ) {
    return false;
  }
  const name = languageNames.of(tag);
  if (!name) {
    return false;
  }
  const subject = normalizedClause(
    name + (claim.level ? ' ' + claim.level : ''),
  );
  const source = normalizedClause(text);
  const statement = modalityStatement(text);
  const valid =
    claim.ref === 'required-languages' && source === subject
      ? claim.relation === 'required'
      : statement?.[1] === subject &&
        !!statement[2] &&
        requirementModality(statement[2]) === claim.relation;
  return (
    valid &&
    !vacancy.segments.some(
      ({ text: other, segmentId }) =>
        segmentId !== claim.ref &&
        containsTerm(other, name) &&
        /\b(?:required|preferred|optional|mandatory)\b/iu.test(other) &&
        normalizedClause(other) !== source,
    )
  );
}

function countryStatement(text: string) {
  const countries = explicitWorkCountries(text);
  if (countries) {
    const relation = /\bonly\b/iu.test(text) ? 'only' : 'allows';
    return { countries, relation };
  }
  const workFrom =
    /^(?:remote )?work from ([^.!?]+?) is (?:explicitly )?(?:(not )?(?:permitted|allowed|available)|(excluded|prohibited))[.!?]?$/iu.exec(
      text,
    );
  if (workFrom?.[1]) {
    const namedCountries = explicitWorkCountries(
      'Work is allowed from ' + workFrom[1],
    );
    if (namedCountries) {
      const relation = (workFrom[2] ?? workFrom[3]) ? 'excludes' : 'allows';
      return { countries: namedCountries, relation };
    }
  }
  return undefined;
}

function anotherWorkCountryClause(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
): boolean {
  return vacancy.segments.some(({ segmentId, text }) => {
    if (segmentId === claim.ref) {
      return false;
    }
    const statement = countryStatement(text);
    if (statement?.relation === 'excludes') {
      return (
        claim.relation === 'worldwide' ||
        statement.countries.some(
          (code) => code !== undefined && claim.values.includes(code),
        )
      );
    }
    if (statement) {
      return !statement.countries.every(
        (code) => code !== undefined && claim.values.includes(code),
      );
    }
    if (worldwide.test(text)) {
      return claim.relation !== 'worldwide';
    }
    if (/^no other work countries are allowed[.!?]?$/iu.test(text)) {
      return false;
    }
    return (
      workCountryWording.test(text) &&
      (qualification.test(text) || availability.test(text))
    );
  });
}

function deniesWorkCountry(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
): boolean {
  return vacancy.segments.some(({ segmentId, text }) => {
    if (segmentId === claim.ref) {
      return false;
    }
    const statement = countryStatement(text);
    if (statement?.relation === 'excludes') {
      return claim.values.some((code) => statement.countries.includes(code));
    }
    return (
      statement?.relation === 'only' &&
      claim.values.some((code) => !statement.countries.includes(code))
    );
  });
}

function verifyCountry(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
  text: string,
): boolean {
  const fact = vacancy.facts.find(
    (entry) => entry.kind === 'work_location',
  )?.value;
  if (claim.relation === 'allows' && deniesWorkCountry(vacancy, claim)) {
    return false;
  }
  if (claim.ref === 'work-location' && fact?.kind !== 'wording') {
    return (
      (claim.relation === 'allows' &&
        fact?.kind === 'countries' &&
        sameValues(fact.values, claim.values)) ||
      (claim.relation === 'worldwide' &&
        fact?.kind === 'worldwide' &&
        !anotherWorkCountryClause(vacancy, claim))
    );
  }
  if (claim.relation === 'worldwide') {
    return (
      worldwide.test(text) &&
      fact?.kind !== 'countries' &&
      !anotherWorkCountryClause(vacancy, claim)
    );
  }
  if (
    fact?.kind === 'countries' &&
    claim.values.some((code) => !fact.values.includes(code))
  ) {
    return false;
  }
  const statement = countryStatement(text);
  if (
    !statement ||
    statement.relation === 'excludes' ||
    qualification.test(text)
  ) {
    return false;
  }
  if (claim.relation === 'only') {
    return (
      vacancy.coverage === 'full_as_supplied' &&
      fact?.kind !== 'worldwide' &&
      (fact?.kind !== 'countries' || sameValues(fact.values, claim.values)) &&
      statement.relation === 'only' &&
      sameValues(statement.countries, claim.values) &&
      !anotherWorkCountryClause(vacancy, claim)
    );
  }
  return claim.values.every((code) => statement.countries.includes(code));
}

const workModes = new Map([
  ['remote', 'remote'],
  ['hybrid', 'hybrid'],
  ['on-site', 'onsite'],
  ['onsite', 'onsite'],
  ['on site', 'onsite'],
]);
const employmentModes = new Map([
  ['full-time', 'full_time'],
  ['full time', 'full_time'],
  ['part-time', 'part_time'],
  ['part time', 'part_time'],
  ['b2b', 'contract_b2b'],
  ['freelance', 'freelance'],
]);

function arrangementStatement(
  text: string,
  modes: ReadonlyMap<string, string>,
) {
  const statement =
    /^(only )?([a-z0-9 ,-]+?) (?:work|arrangements?|contracts?) (?:is|are) (?:offered|available|permitted)( exclusively| only)?[.!?]?$/iu.exec(
      text,
    );
  if (!statement?.[2]) {
    return undefined;
  }
  const values = statement[2]
    .toLowerCase()
    .split(/,\s*|\s+(?:and|or)\s+/u)
    .map((value) => modes.get(value.trim()));
  if (values.includes(undefined)) {
    return undefined;
  }
  return { values, exclusive: !!(statement[1] ?? statement[3]) };
}

function verifyArrangement(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
  text: string,
): boolean {
  const isWork = claim.kind === 'work_arrangement';
  const modes = isWork ? workModes : employmentModes;
  const employmentTypes = vacancy.facts.find(
    (entry) => entry.kind === 'employment_types',
  )?.value;
  const normalizedOffer =
    claim.ref === 'employment-types' &&
    !isWork &&
    claim.relation === 'offered' &&
    !!employmentTypes &&
    claim.values.every((value) =>
      employmentTypes.some(
        (wording) => modes.get(wording.toLowerCase()) === value,
      ),
    );
  const statement = arrangementStatement(text, modes);
  if (!normalizedOffer && !statement) {
    return false;
  }
  if (
    statement &&
    !claim.values.every((value) => statement.values.includes(value))
  ) {
    return false;
  }
  const isExclusive = claim.relation === 'only';
  const clauses = isWork
    ? /\b(?:work|arrangements?)\b/iu
    : /\b(?:employment|contracts?|arrangements?)\b/iu;
  const competing = vacancy.segments.some(
    ({ segmentId, text: other }) =>
      segmentId !== claim.ref &&
      clauses.test(other) &&
      [...modes].some(
        ([wording, value]) =>
          (isExclusive || claim.values.includes(value)) &&
          containsTerm(other, wording),
      ) &&
      (isExclusive ||
        qualification.test(other) ||
        qualifiedAvailability.test(other)),
  );
  if (competing) {
    return false;
  }
  if (!isExclusive) {
    return true;
  }
  return (
    !!statement?.exclusive &&
    vacancy.coverage === 'full_as_supplied' &&
    sameValues(statement.values, claim.values) &&
    (isWork ||
      !employmentTypes?.some(
        (wording) =>
          !claim.values.some(
            (value) => value === modes.get(wording.toLowerCase()),
          ),
      ))
  );
}

// English display names of ISO 639-1 languages identify bare language conditions.
const languageSubjects = new Set(
  Array.from({ length: 26 * 26 }, (_, index) =>
    languageNames
      .of(String.fromCharCode(97 + Math.floor(index / 26), 97 + (index % 26)))
      ?.toLowerCase(),
  ).filter((name) => name !== undefined),
);

export function isStandaloneConditionV3(text: string): boolean {
  const language = modalityStatement(text);
  if (language?.[1] && language[2]) {
    const subject = language[1].replace(/ (?:[abc][12]|native)$/u, '');
    if (
      requirementModality(language[2]) !== 'required' ||
      languageSubjects.has(subject)
    ) {
      return true;
    }
    const jurisdiction = /^work authori[sz]ation in (.+)$/u.exec(subject)?.[1];
    if (jurisdiction) {
      const countries = explicitWorkCountries(
        'Work is allowed from ' + jurisdiction,
      );
      if (countries?.every((code) => code !== undefined)) {
        return true;
      }
    }
  }
  const countries = countryStatement(text)?.countries;
  return (
    !!countries?.every((code) => code !== undefined) ||
    worldwide.test(text) ||
    arrangementStatement(text, workModes) !== undefined ||
    arrangementStatement(text, employmentModes) !== undefined
  );
}

export function verifyCriticalV3(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
  evidence: EvidenceV3 | undefined,
): boolean {
  if (!evidence || claim.ref === 'title') {
    return false;
  }
  const { quote } = evidence;
  switch (claim.kind) {
    case 'language':
      return verifyLanguage(vacancy, claim, quote);
    case 'work_countries':
      return verifyCountry(vacancy, claim, quote);
    case 'work_arrangement':
    case 'employment_arrangement':
      return verifyArrangement(vacancy, claim, quote);
  }
}

export function hasTechnicalEvidenceV3(
  claim: ScreeningTechnicalClaimV3,
  evidence: EvidenceV3,
): boolean {
  if (
    !claim.ref.startsWith('d-') ||
    !containsTerm(evidence.quote, claim.name)
  ) {
    return false;
  }
  if (claim.role === 'responsibility') {
    return (
      claim.requirement === 'unspecified' &&
      claim.polarity === 'affirmed' &&
      supportsDuty(evidence.quote)
    );
  }
  if (claim.role !== 'qualification') {
    return false;
  }
  const text = normalizedClause(evidence.quote);
  const name = claim.name.toLowerCase();
  if (
    text === 'no ' + name + ' is required' ||
    text === name + ' is not required'
  ) {
    return claim.polarity === 'negated' && claim.requirement !== 'preferred';
  }
  const statement = modalityStatement(text);
  if (
    !statement?.[2] ||
    (statement[1] !== name && statement[1] !== name + ' experience')
  ) {
    return false;
  }
  return (
    claim.polarity === 'affirmed' &&
    requirementModality(statement[2]) === claim.requirement
  );
}

export function displayCountryV3(code: string): string {
  return regionNames.of(code) ?? code;
}
