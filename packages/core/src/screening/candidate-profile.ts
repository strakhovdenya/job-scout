import { z } from 'zod';
import { hashIngestionJson } from '../ingestion/canonical-json.ts';

export type Id = string;
export type Text = string;
export type Country = string;
export type Sha256 = string;
export type SafeInt = number;
type Month = string;
type Cefr = 'A1' | 'A2' | 'B1' | 'B2' | 'C1' | 'C2';

export const screeningProblemCodeSchema = z.enum([
  'invalid_profile',
  'unsupported_profile_version',
  'invalid_vacancy',
  'unsafe_input',
  'invalid_work_order',
  'binding_mismatch',
  'schema_violation',
  'invalid_evidence_basis',
  'projection_too_large',
  'invalid_script',
  'request_too_large',
  'request_contract_failure',
  'invalid_execution_budget',
  'cancelled',
  'timeout',
  'no_response',
  'empty_response',
  'invalid_json',
  'response_too_large',
  'multiple_final_events',
  'unexpected_output',
  'refused',
  'model_failure',
  'runner_initialization_failed',
  'runner_cleanup_failed',
  'runner_cleanup_timeout',
  'invalid_catalog',
  'command_budget',
  'case_not_due',
  'case_expired',
  'case_ineligible',
  'invalid_environment',
  'invalid_arguments',
]);
export type ProblemCode = z.infer<typeof screeningProblemCodeSchema>;
export const screeningSafeFieldSchema = z.enum([
  'profile',
  'profile.schemaVersion',
  'profile.profileRevision',
  'profile.directions',
  'profile.experience',
  'profile.transferableSkills',
  'profile.work',
  'profile.seniorities',
  'profile.languages',
  'profile.hardConstraints',
  'profile.softPreferences',
  'vacancy',
  'vacancy.identity',
  'vacancy.content',
  'vacancy.description',
  'request',
  'response',
  'evidence',
  'evaluation',
  'catalog',
  'environment',
  'arguments',
]);
export type SafeField = z.infer<typeof screeningSafeFieldSchema>;
export const screeningProblemSchema = z.strictObject({
  code: screeningProblemCodeSchema,
  field: screeningSafeFieldSchema.nullable(),
});
export interface Problem {
  code: ProblemCode;
  field: SafeField | null;
}
export type Result<T> =
  { kind: 'ok'; value: T } | { kind: 'unresolved'; problem: Problem };

export type WorkMode = 'remote' | 'hybrid' | 'onsite';
export type EmploymentMode =
  'full_time' | 'part_time' | 'contract_b2b' | 'freelance';
export type Seniority = 'junior' | 'junior_plus' | 'middle' | 'senior';
export type EvidenceTier =
  'commercial_production' | 'independent' | 'portfolio' | 'training';
export type LanguageLevel =
  { kind: 'native' | 'unknown' } | { kind: 'cefr'; low: Cefr; high: Cefr };
export interface Direction {
  id: Id;
  label: Text;
  responsibilities: readonly Text[];
  technologyAliases: readonly Text[];
  contextTerms: readonly Text[];
}
export interface Experience {
  id: Id;
  tier: EvidenceTier;
  roleFamily: Text;
  technologies: readonly Text[];
  capabilities: readonly Text[];
  fromMonth: Month | null;
  toMonth: Month | null;
}
export interface TransferableSkill {
  label: Text;
  experienceIds: readonly Id[];
}
export interface Authorization {
  country: Country;
  state: 'authorized' | 'unknown';
}
export interface ProfileLanguage {
  tag: string;
  level: LanguageLevel;
  workingUse: boolean | null;
  improving: boolean | null;
}
export type HardConstraint =
  | { kind: 'eligible_work_country'; id: Id; countries: readonly Country[] }
  | { kind: 'allowed_work_arrangement'; id: Id; modes: readonly WorkMode[] }
  | {
      kind: 'allowed_employment_arrangement';
      id: Id;
      modes: readonly EmploymentMode[];
    };
export type SoftPreference =
  | { kind: 'preferred_employer_regions'; regions: readonly Country[] }
  | { kind: 'preferred_work_modes'; modes: readonly WorkMode[] }
  | { kind: 'preferred_employment_modes'; modes: readonly EmploymentMode[] }
  | {
      kind: 'complementary_technology' | 'outside_direction_technology';
      technologies: readonly Text[];
    };
export interface CandidateProfileV1 {
  schemaVersion: 1;
  profileRevision: Id;
  directions: {
    primary: readonly Direction[];
    additional: readonly Direction[];
  };
  experience: readonly Experience[];
  transferableSkills: readonly TransferableSkill[];
  work: {
    country: Country;
    locality: Text | null;
    authorization: readonly Authorization[];
    hybridRadiusKm: SafeInt | null;
    arrangements: readonly WorkMode[];
    employment: readonly EmploymentMode[];
  };
  seniorities: readonly Seniority[];
  languages: readonly ProfileLanguage[];
  hardConstraints: readonly HardConstraint[];
  softPreferences: readonly SoftPreference[];
}
export interface CandidateProfileIdentityV1 {
  schemaVersion: 1;
  profileRevision: Id;
  sha256: Sha256;
}

export const screeningId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
export const screeningHash = z.string().regex(/^[a-f0-9]{64}$/u);
export const screeningInt = z.int().nonnegative();

export function safeScreeningText(text: string, whitespace = false): boolean {
  const inspected = whitespace ? text.replaceAll(/[\t\n\r]/gu, '') : text;
  return (
    inspected.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}]/u.test(inspected)
  );
}

export const screeningText = z
  .string()
  .refine(
    (text) =>
      safeScreeningText(text) &&
      !!text &&
      text.trim() === text &&
      text.normalize('NFC') === text &&
      Buffer.byteLength(text) <= 192,
  );

const profileText = z
  .string()
  .refine((text) => safeScreeningText(text))
  .transform((text) => text.trim().normalize('NFC'))
  .pipe(screeningText);

export function isScreeningData(
  value: unknown,
  limit = 16,
  whitespace = false,
): boolean {
  let remaining = 120_000;
  function check(item: unknown, depth: number): boolean {
    remaining -= 1;
    if (remaining < 0) {
      return false;
    }
    if (typeof item === 'string') {
      return safeScreeningText(item, whitespace);
    }
    if (typeof item === 'number') {
      return Number.isFinite(item);
    }
    if (item === null || typeof item === 'boolean') {
      return true;
    }
    if (typeof item !== 'object' || depth >= limit) {
      return false;
    }
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== null && prototype !== Object.prototype
    ) {
      return false;
    }
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) {
      return false;
    }
    for (const key of keys) {
      if (array && key === 'length') {
        continue;
      }
      if (
        typeof key !== 'string' ||
        (array &&
          (!/^(?:0|[1-9][0-9]*)$/u.test(key) || Number(key) >= item.length)) ||
        !safeScreeningText(key) ||
        key === '__proto__' ||
        key === 'prototype' ||
        key === 'constructor'
      ) {
        return false;
      }
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (
        !descriptor?.enumerable ||
        !('value' in descriptor) ||
        !check(descriptor.value, depth + 1)
      ) {
        return false;
      }
    }
    return true;
  }
  try {
    return check(value, 0);
  } catch {
    return false;
  }
}

export const assignedScreeningCountries: ReadonlySet<string> = new Set(
  `
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT
JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ
OM
PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA
RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ
VA VC VE VG VI VN VU
WF WS
YE YT
ZA ZM ZW
`
    .trim()
    .split(/\s+/u),
);

export const screeningCountry = z
  .string()
  .refine((value) => assignedScreeningCountries.has(value));
export const workModeSchema = z.enum(['remote', 'hybrid', 'onsite']);
export const employmentModeSchema = z.enum([
  'full_time',
  'part_time',
  'contract_b2b',
  'freelance',
]);
export const senioritySchema = z.enum([
  'junior',
  'junior_plus',
  'middle',
  'senior',
]);

export function compareScreeningText(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

function canonicalSet<T extends z.ZodType>(
  schema: T,
  minimum: number,
  maximum: number,
  key: (value: z.output<T>) => string,
) {
  return z
    .array(schema)
    .min(minimum)
    .max(maximum)
    .refine((items) => new Set(items.map(key)).size === items.length)
    .transform((items) =>
      items.toSorted((a, b) => compareScreeningText(key(a), key(b))),
    );
}

const byValue = (value: string) => value;
const byId = ({ id }: { id: string }) => id;
const textSet = (minimum: number) =>
  canonicalSet(profileText, minimum, 16, byValue);
const workModes = (minimum: number) =>
  canonicalSet(workModeSchema, minimum, 3, byValue);
const employmentModes = (minimum: number) =>
  canonicalSet(employmentModeSchema, minimum, 4, byValue);
const countrySet = canonicalSet(screeningCountry, 1, 16, byValue);
const monthSchema = z.string().regex(/^(?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])$/u);
const cefr = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const;
const cefrSchema = z.enum(cefr);

const directionSchema = z.strictObject({
  id: screeningId,
  label: profileText,
  responsibilities: z.array(profileText).min(1).max(16),
  technologyAliases: textSet(0),
  contextTerms: textSet(0),
});
const experienceSchema = z
  .strictObject({
    id: screeningId,
    tier: z.enum([
      'commercial_production',
      'independent',
      'portfolio',
      'training',
    ]),
    roleFamily: profileText,
    technologies: textSet(0),
    capabilities: textSet(0),
    fromMonth: monthSchema.nullable().default(null),
    toMonth: monthSchema.nullable().default(null),
  })
  .refine(
    ({ fromMonth, toMonth }) =>
      fromMonth === null || toMonth === null || fromMonth <= toMonth,
  );

export const transferableSkillSchema = z.strictObject({
  label: profileText,
  experienceIds: canonicalSet(screeningId, 1, 16, byValue),
});
export const authorizationSchema = z.strictObject({
  country: screeningCountry,
  state: z.enum(['authorized', 'unknown']),
});
const levelSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal(['native', 'unknown']) }),
    z.strictObject({
      kind: z.literal('cefr'),
      low: cefrSchema,
      high: cefrSchema,
    }),
  ])
  .refine(
    (value) =>
      value.kind !== 'cefr' ||
      cefr.indexOf(value.low) <= cefr.indexOf(value.high),
  );

export const profileLanguageSchema = z.strictObject({
  tag: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,63}$/u)
    .transform((value, context) => {
      try {
        const [tag] = Intl.getCanonicalLocales(value);
        if (tag && tag.length <= 63) {
          return tag;
        }
      } catch {
        // Invalid locale syntax.
      }
      context.addIssue({ code: 'custom', message: 'Invalid language tag' });
      return z.NEVER;
    }),
  level: levelSchema,
  workingUse: z.boolean().nullable().default(null),
  improving: z.boolean().nullable().default(null),
});

export const hardConstraintSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('eligible_work_country'),
    id: screeningId,
    countries: countrySet,
  }),
  z.strictObject({
    kind: z.literal('allowed_work_arrangement'),
    id: screeningId,
    modes: workModes(1),
  }),
  z.strictObject({
    kind: z.literal('allowed_employment_arrangement'),
    id: screeningId,
    modes: employmentModes(1),
  }),
]);
export const softPreferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('preferred_employer_regions'),
    regions: countrySet,
  }),
  z.strictObject({
    kind: z.literal('preferred_work_modes'),
    modes: workModes(1),
  }),
  z.strictObject({
    kind: z.literal('preferred_employment_modes'),
    modes: employmentModes(1),
  }),
  z.strictObject({
    kind: z.literal([
      'complementary_technology',
      'outside_direction_technology',
    ]),
    technologies: textSet(1),
  }),
]);

function hasCommonOperand(sets: readonly (readonly string[])[]): boolean {
  const [first, ...others] = sets;
  return (
    first === undefined ||
    first.some((operand) => others.every((set) => set.includes(operand)))
  );
}

const profileShape = z
  .strictObject({
    schemaVersion: z.literal(1),
    profileRevision: screeningId,
    directions: z
      .strictObject({
        primary: canonicalSet(directionSchema, 0, 16, byId),
        additional: canonicalSet(directionSchema, 0, 16, byId),
      })
      .refine(({ primary, additional }) => {
        const ids = [...primary, ...additional].map(byId);
        return ids.length > 0 && new Set(ids).size === ids.length;
      }),
    experience: canonicalSet(experienceSchema, 0, 32, byId),
    transferableSkills: canonicalSet(
      transferableSkillSchema,
      0,
      32,
      (item) => item.label,
    ),
    work: z.strictObject({
      country: screeningCountry,
      locality: profileText.nullable().default(null),
      authorization: canonicalSet(
        authorizationSchema,
        0,
        16,
        (item) => item.country,
      ),
      hybridRadiusKm: screeningInt.nullable().default(null),
      arrangements: workModes(0),
      employment: employmentModes(0),
    }),
    seniorities: canonicalSet(senioritySchema, 0, 4, byValue),
    languages: canonicalSet(profileLanguageSchema, 0, 16, (item) => item.tag),
    hardConstraints: canonicalSet(hardConstraintSchema, 0, 16, byId).refine(
      (rules) => {
        const countries = rules.flatMap((rule) =>
          rule.kind === 'eligible_work_country' ? [rule.countries] : [],
        );
        const workModes = rules.flatMap((rule) =>
          rule.kind === 'allowed_work_arrangement' ? [rule.modes] : [],
        );
        const employmentModes = rules.flatMap((rule) =>
          rule.kind === 'allowed_employment_arrangement' ? [rule.modes] : [],
        );
        return (
          hasCommonOperand(countries) &&
          hasCommonOperand(workModes) &&
          hasCommonOperand(employmentModes)
        );
      },
    ),
    softPreferences: canonicalSet(
      softPreferenceSchema,
      0,
      32,
      (item) => item.kind,
    ),
  })
  .refine(
    ({ experience, transferableSkills }) => {
      const ids = new Set(experience.map(byId));
      return transferableSkills.every((item) =>
        item.experienceIds.every((id) => ids.has(id)),
      );
    },
    { path: ['transferableSkills'] },
  );

export const candidateProfileSchema: z.ZodType<CandidateProfileV1> = z
  .unknown()
  .refine((value) => isScreeningData(value))
  .pipe(profileShape);
export const candidateProfileIdentitySchema = z.strictObject({
  schemaVersion: z.literal(1),
  profileRevision: screeningId,
  sha256: screeningHash,
});

const profileFields = new Map<string, SafeField>([
  ['schemaVersion', 'profile.schemaVersion'],
  ['profileRevision', 'profile.profileRevision'],
  ['directions', 'profile.directions'],
  ['experience', 'profile.experience'],
  ['transferableSkills', 'profile.transferableSkills'],
  ['work', 'profile.work'],
  ['seniorities', 'profile.seniorities'],
  ['languages', 'profile.languages'],
  ['hardConstraints', 'profile.hardConstraints'],
  ['softPreferences', 'profile.softPreferences'],
]);

export function parseScreeningProfile(
  profile: unknown,
): Result<CandidateProfileV1> {
  const parsed = candidateProfileSchema.safeParse(profile);
  if (parsed.success) {
    return { kind: 'ok', value: parsed.data };
  }
  const field =
    profileFields.get(String(parsed.error.issues[0]?.path[0])) ?? 'profile';
  const descriptor =
    field === 'profile.schemaVersion' &&
    typeof profile === 'object' &&
    profile !== null
      ? Object.getOwnPropertyDescriptor(profile, 'schemaVersion')
      : undefined;
  const code =
    descriptor && 'value' in descriptor && descriptor.value !== 1
      ? 'unsupported_profile_version'
      : 'invalid_profile';
  return { kind: 'unresolved', problem: { code, field } };
}

export function identityForProfile(
  profile: CandidateProfileV1,
): CandidateProfileIdentityV1 {
  return {
    schemaVersion: 1,
    profileRevision: profile.profileRevision,
    sha256: hashIngestionJson(profile),
  };
}

export function getCandidateProfileIdentity(
  profile: unknown,
): Result<CandidateProfileIdentityV1> {
  const parsed = parseScreeningProfile(profile);
  if (parsed.kind === 'unresolved') {
    return parsed;
  }
  return { kind: 'ok', value: identityForProfile(parsed.value) };
}
