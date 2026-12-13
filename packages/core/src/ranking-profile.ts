import type {
  Direction,
  EmploymentMode,
  EvidenceTier,
  ProfileLanguage,
  Seniority,
  SoftPreference,
} from './screening/candidate-profile.ts';
import type { CompactProfileV1 } from './screening/input.ts';

const tiers: Record<EvidenceTier, string> = {
  commercial_production: 'Commercial production experience',
  independent: 'Independent experience',
  portfolio: 'Portfolio experience',
  training: 'Training',
};

const employment: Record<EmploymentMode, string> = {
  contract_b2b: 'B2B contract',
  full_time: 'full-time',
  part_time: 'part-time',
  freelance: 'freelance',
};

const seniorities: Record<Seniority, string> = {
  junior: 'junior',
  junior_plus: 'junior plus',
  middle: 'middle',
  senior: 'senior',
};

function list(values: readonly string[]): string {
  return values.length === 0 ? 'not stated' : values.join(', ');
}

function section(heading: string, lines: readonly string[]): string {
  return [heading, ...lines.map((line) => '- ' + line)].join('\n');
}

function direction(
  kind: 'Primary' | 'Additional',
  interest: Omit<Direction, 'label'>,
): string {
  return `${kind} direction ${interest.id}: ${list(interest.responsibilities)}. Associated technologies: ${list(interest.technologyAliases)}. Context: ${list(interest.contextTerms)}.`;
}

function language({
  tag,
  level,
  workingUse,
  improving,
}: ProfileLanguage): string {
  let proficiency = 'proficiency unknown';
  if (level.kind === 'native') {
    proficiency = 'native';
  }
  if (level.kind === 'cefr') {
    proficiency =
      level.low === level.high
        ? `CEFR ${level.low}`
        : `CEFR ${level.low}–${level.high}`;
  }
  const use = preferenceState(workingUse, 'confirmed');
  const improvement = preferenceState(improving, 'yes');
  return `${tag}: ${proficiency}; working use ${use}; improving ${improvement}.`;
}

function preferenceState(value: boolean | null, positive: string): string {
  if (value === null) {
    return 'unknown';
  }
  return value ? positive : 'no';
}

function preference(value: SoftPreference): string {
  switch (value.kind) {
    case 'complementary_technology':
      return `Soft preference (complementary technologies): ${list(value.technologies)}.`;
    case 'outside_direction_technology':
      return `Soft preference (technologies outside target directions): ${list(value.technologies)}.`;
    case 'preferred_employer_regions':
      return `Soft preference (employer regions): ${list(value.regions)}.`;
    case 'preferred_employment_modes':
      return `Soft preference (employment arrangements): ${list(value.modes.map((mode) => employment[mode]))}.`;
    case 'preferred_work_modes':
      return `Soft preference (work arrangements): ${list(value.modes)}.`;
  }
}

export function renderRankingProfile(profile: CompactProfileV1): string {
  const {
    experience,
    transferableSkills,
    directions,
    work,
    hardConstraints,
    languages,
    softPreferences,
  } = profile;
  const locations = hardConstraints
    .filter((rule) => rule.kind === 'eligible_work_country')
    .map(
      ({ id, countries }) =>
        `Hard geographic rule ${id}: Work locations are limited to ${list(countries)}. No other work country is acceptable under this rule.`,
    );
  return [
    section(
      'Professional experience',
      experience.length === 0
        ? ['No experience entries supplied.']
        : experience.map(
            (entry) =>
              `${entry.id}: ${tiers[entry.tier]} in ${entry.roleFamily}. Confirmed capabilities: ${list(entry.capabilities)}. Technologies used: ${list(entry.technologies)}.`,
          ),
    ),
    section('Technical and transferable skills', [
      'The entries above establish confirmed technical experience at the stated tiers. Technologies associated with the interests below do not by themselves establish experience.',
      ...(transferableSkills.length === 0
        ? ['No transferable skills supplied.']
        : transferableSkills.map(
            ({ label, experienceIds }, index) =>
              `Transferable skill ${index + 1}: ${label}, supported by ${list(experienceIds)}.`,
          )),
    ]),
    section('Professional interests', [
      ...directions.primary.map((entry) => direction('Primary', entry)),
      ...directions.additional.map((entry) => direction('Additional', entry)),
    ]),
    section('Acceptable work locations', [
      `The profile's recorded work country is ${work.country}.`,
      ...(locations.length === 0
        ? ['No closed work-country rule supplied.']
        : locations),
    ]),
    section('Legal work authorization', [
      ...work.authorization
        .filter(({ state }) => state === 'authorized')
        .map(({ country }) => `${country}: Authorized.`),
      ...work.authorization
        .filter(({ state }) => state === 'unknown')
        .map(({ country }) => `${country}: Unknown.`),
      ...(work.authorization.length === 0
        ? ['No authorization entries supplied.']
        : []),
      'Authorization for any other country is not stated. An acceptable work location does not establish legal work authorization.',
    ]),
    section('Employment preferences and constraints', [
      `Listed employment arrangements: ${list(work.employment.map((mode) => employment[mode]))}.`,
      ...hardConstraints
        .filter((rule) => rule.kind === 'allowed_employment_arrangement')
        .map(
          ({ id, modes }) =>
            `Hard employment rule ${id}: Only ${list(modes.map((mode) => employment[mode]))} permitted.`,
        ),
      `Listed work arrangements: ${list(work.arrangements)}.`,
      ...hardConstraints
        .filter((rule) => rule.kind === 'allowed_work_arrangement')
        .map(
          ({ id, modes }) =>
            `Hard work-arrangement rule ${id}: Only ${list(modes)} permitted.`,
        ),
      'Hybrid eligibility is unknown.',
    ]),
    section('Other relevant profile information', [
      `Seniority levels: ${list(profile.seniorities.map((value) => seniorities[value]))}.`,
      ...(languages.length === 0
        ? ['No language preferences supplied.']
        : languages.map(language)),
      ...(softPreferences.length === 0
        ? ['No other soft preferences supplied.']
        : softPreferences.map(preference)),
    ]),
  ].join('\n\n');
}
