import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import {
  containsTerm,
  explicitWorkCountries,
  sameValues,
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
const availability =
  /\b(?:also|eligible|allowed|permitted|available|excluded|restricted)\b/iu;
const languageModalities = new Map([
  ['mandatory', 'required'],
  ['optional', 'not_required'],
  ['not required', 'not_required'],
]);

function verifyLanguage(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
  text: string,
): boolean {
  const tag = claim.values[0];
  if (!tag) {
    return false;
  }
  const name = languageNames.of(tag);
  if (
    !name ||
    (!claim.ref.startsWith('d-') && claim.ref !== 'required-languages')
  ) {
    return false;
  }
  const subject = name + (claim.level ? ' ' + claim.level : '');
  const source = text
    .trim()
    .replace(/[.!?]$/u, '')
    .toLowerCase();
  const normalized = subject.toLowerCase();
  if (claim.ref === 'required-languages' && source === normalized) {
    return claim.relation === 'required';
  }
  const statement =
    /^(.*?) is (required|mandatory|preferred|not required|optional)(?: for ([\p{L}\p{N} -]+))?$/iu.exec(
      source,
    );
  if (
    statement?.[1] !== normalized ||
    (statement[3] && /\b(?:and|or|but|if|unless)\b/iu.test(statement[3]))
  ) {
    return false;
  }
  const requirement = statement[2];
  if (
    !requirement ||
    (languageModalities.get(requirement) ?? requirement) !== claim.relation
  ) {
    return false;
  }
  return !vacancy.segments.some(
    ({ text: other, segmentId }) =>
      segmentId !== claim.ref &&
      containsTerm(other, name) &&
      /\b(?:required|preferred|optional|mandatory)\b/iu.test(other) &&
      other
        .trim()
        .replace(/[.!?]$/u, '')
        .toLowerCase() !== source,
  );
}

function anotherWorkCountryClause(
  vacancy: Vacancy,
  claim: ScreeningCriticalClaimV3,
): boolean {
  return vacancy.segments.some(({ segmentId, text }) => {
    if (segmentId === claim.ref) {
      return qualification.test(text) && claim.relation !== 'allows';
    }
    const explicit = explicitWorkCountries(text);
    if (explicit) {
      return !explicit.every(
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
      qualification.test(text) ||
      (/\b(?:work|remote|location|countr(?:y|ies)|jurisdiction|based|relocation|candidates?)\b/iu.test(
        text,
      ) &&
        availability.test(text))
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
    const denial =
      /^(?:remote )?work from ([^.!?]+?) is (?:not (?:allowed|permitted|available)|excluded|prohibited)[.!?]?$/iu.exec(
        text,
      );
    if (denial?.[1]) {
      const countries = explicitWorkCountries(
        'Work is allowed from ' + denial[1],
      );
      return claim.values.some((code) => countries?.includes(code));
    }
    const otherCountries = explicitWorkCountries(text);
    return (
      !!otherCountries &&
      /\bonly\b/iu.test(text) &&
      claim.values.some((code) => !otherCountries.includes(code))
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
  if (claim.relation === 'only') {
    return (
      vacancy.coverage === 'full_as_supplied' &&
      fact?.kind !== 'worldwide' &&
      (fact?.kind !== 'countries' || sameValues(fact.values, claim.values)) &&
      /\bonly\b/iu.test(text) &&
      sameValues(explicitWorkCountries(text) ?? [], claim.values) &&
      !anotherWorkCountryClause(vacancy, claim)
    );
  }
  if (qualification.test(text)) {
    return false;
  }
  const permission =
    /^(?:remote )?work from ([^.!?]+?) is (?:explicitly )?(?:permitted|allowed|available)[.!?]?$/iu.exec(
      text,
    );
  const countries =
    explicitWorkCountries(text) ??
    (permission?.[1]
      ? explicitWorkCountries('Work is allowed from ' + permission[1])
      : undefined);
  return (
    countries !== undefined &&
    claim.values.every((code) => countries.includes(code))
  );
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

function arrangementValues(text: string, modes: ReadonlyMap<string, string>) {
  return text
    .toLowerCase()
    .split(/,\s*|\s+(?:and|or)\s+/u)
    .map((value) => modes.get(value.trim()));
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
  if (
    claim.ref === 'employment-types' &&
    !isWork &&
    claim.relation === 'offered'
  ) {
    return (
      !!employmentTypes &&
      claim.values.every((value) =>
        employmentTypes.some(
          (wording) => modes.get(wording.toLowerCase()) === value,
        ),
      )
    );
  }
  const clause =
    /^(only )?([a-z0-9 ,-]+?) (?:work|arrangement[s]?|contract[s]?) (?:is|are) (?:offered|available|permitted)(?: exclusively| only)?[.!?]?$/iu;
  const statement = clause.exec(text);
  if (!statement?.[2]) {
    return false;
  }
  const values = arrangementValues(statement[2], modes);
  if (
    values.includes(undefined) ||
    !claim.values.every((value) => values.includes(value))
  ) {
    return false;
  }
  if (claim.relation === 'offered') {
    return true;
  }
  const exclusive =
    !!statement[1] || /(?: exclusively| only)[.!?]?$/iu.test(text);
  const competing =
    vacancy.segments.some(
      ({ segmentId, text: other }) =>
        segmentId !== claim.ref &&
        (qualification.test(other) ||
          [...modes.keys()].some((mode) => containsTerm(other, mode))),
    ) ||
    (!isWork &&
      !!employmentTypes?.some(
        (wording) =>
          !claim.values.some(
            (value) => value === modes.get(wording.toLowerCase()),
          ),
      ));
  return (
    exclusive &&
    vacancy.coverage === 'full_as_supplied' &&
    sameValues(values, claim.values) &&
    !competing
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
  const text = evidence.quote.toLowerCase().replace(/[.!?]$/u, '');
  const name = claim.name.toLowerCase();
  if (
    text.startsWith('no ' + name + ' is required') ||
    text.startsWith(name + ' is not required')
  ) {
    return (
      claim.role === 'qualification' &&
      claim.polarity === 'negated' &&
      claim.requirement !== 'preferred'
    );
  }
  const statement =
    /^(.+?) is (required|mandatory|preferred)(?: for [\p{L}\p{N} -]+)?$/u.exec(
      text,
    );
  if (statement?.[1] !== name && statement?.[1] !== name + ' experience') {
    return true;
  }
  const requirement = statement[2] === 'preferred' ? 'preferred' : 'required';
  return (
    claim.role === 'qualification' &&
    claim.requirement === requirement &&
    claim.polarity === 'affirmed'
  );
}

export function displayCountryV3(code: string): string {
  return regionNames.of(code) ?? code;
}
