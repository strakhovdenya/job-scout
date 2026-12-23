import { z } from 'zod';
import { hashIngestionJson } from '../ingestion/canonical-json.ts';
import { projectSignificantContent } from '../ingestion/duplicate-inputs.ts';
import { vacancyObservationSchema } from '../ingestion/observation.ts';
import { boundedUtf8 } from '../ingestion/values.ts';
import {
  authorizationSchema,
  candidateProfileIdentitySchema,
  employmentModeSchema,
  hardConstraintSchema,
  identityForProfile,
  isScreeningData,
  parseScreeningProfile,
  profileLanguageSchema,
  safeScreeningText,
  screeningCountry,
  screeningHash,
  screeningId,
  screeningInt,
  screeningText,
  senioritySchema,
  softPreferenceSchema,
  transferableSkillSchema,
  workModeSchema,
  type CandidateProfileV1,
} from './candidate-profile.ts';

import type { VacancyObservation, RecordId } from '../ingestion/observation.ts';
import type {
  Authorization,
  CandidateProfileIdentityV1,
  Country,
  Direction,
  EmploymentMode,
  Experience,
  HardConstraint,
  Id,
  ProfileLanguage,
  Result,
  Seniority,
  Sha256,
  SoftPreference,
  TransferableSkill,
  WorkMode,
} from './candidate-profile.ts';

export interface ScreeningVacancyInputV1 {
  observation: VacancyObservation;
  revision: number;
}
type Coverage = 'full_as_supplied' | 'excerpt_only' | 'missing';
export type ScreeningTextSegment =
  | { field: 'title'; segmentId: 'title'; text: string }
  | { field: 'description'; segmentId: Id; text: string };
export type WorkLocationValue =
  | { kind: 'unknown' }
  | { kind: 'worldwide' }
  | { kind: 'countries'; values: readonly Country[] }
  | { kind: 'wording'; text: string };
export type TimezoneValue =
  | { kind: 'unknown' }
  | { kind: 'unrestricted' }
  | { kind: 'offsets'; hours: readonly number[] };
export type SourceWording =
  { kind: 'unknown' } | { kind: 'stated'; text: string };
export type SourceCountry =
  { kind: 'unknown' } | { kind: 'stated'; code: Country };
export type PostingLanguage =
  { kind: 'unknown' } | { kind: 'stated'; code: string };
export type SourceFact =
  | {
      kind: 'work_location';
      segmentId: 'work-location';
      value: WorkLocationValue;
    }
  | { kind: 'timezone'; segmentId: 'timezone'; value: TimezoneValue }
  | {
      kind: 'required_languages';
      segmentId: 'required-languages';
      value: SourceWording;
    }
  | {
      kind: 'contractual_eligibility';
      segmentId: 'contractual-eligibility';
      value: SourceWording;
    }
  | {
      kind: 'employment_types';
      segmentId: 'employment-types';
      value: readonly string[] | null;
    }
  | {
      kind: 'employer_country';
      segmentId: 'employer-country';
      value: SourceCountry;
    }
  | {
      kind: 'posting_language';
      segmentId: 'posting-language';
      value: PostingLanguage;
    };
export type CompactDirection = Omit<Direction, 'label'>;
export type CompactExperience = Omit<Experience, 'fromMonth' | 'toMonth'>;
export interface CompactProfileV1 {
  directions: {
    primary: readonly CompactDirection[];
    additional: readonly CompactDirection[];
  };
  experience: readonly CompactExperience[];
  transferableSkills: readonly TransferableSkill[];
  work: {
    country: Country;
    authorization: readonly Authorization[];
    arrangements: readonly WorkMode[];
    employment: readonly EmploymentMode[];
    hybridEligible: boolean | null;
  };
  seniorities: readonly Seniority[];
  languages: readonly ProfileLanguage[];
  hardConstraints: readonly HardConstraint[];
  softPreferences: readonly SoftPreference[];
}
export interface ScreeningInputV1 {
  contractVersion: 1;
  profile: CompactProfileV1;
  vacancy: {
    coverage: Coverage;
    segments: readonly ScreeningTextSegment[];
    facts: readonly SourceFact[];
  };
}
export interface ScreeningBasisIdentityV1 {
  recordId: RecordId;
  revision: number;
  significantHash: Sha256;
  observationHash: Sha256;
  profile: CandidateProfileIdentityV1;
  inputHash: Sha256;
}

declare const basisBrand: unique symbol;
export type ScreeningBasisV1 = Readonly<{
  [basisBrand]: true;
  identity: ScreeningBasisIdentityV1;
  input: ScreeningInputV1;
}>;

const coverageSchema = z.enum(['full_as_supplied', 'excerpt_only', 'missing']);
const revisionSchema = screeningInt.min(1);
const segmentId = z
  .string()
  .regex(/^d-(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-6])$/u);

function safeVacancyText(text: string): boolean {
  return !text.includes('\r') && safeScreeningText(text, true);
}

function modelText(limit: number) {
  return boundedUtf8(limit).refine(
    (text) =>
      /\S/u.test(text) && safeVacancyText(text) && !containsPrivateText(text),
  );
}

const compactTelephone =
  /\b(?:(?:contact|mobile|whatsapp)\s*:\s*|(?:phone|tel(?:ephone)?)(?:\s*[:.]\s*|\s+))\+?\d{7,15}\b/iu;

const formattedTelephone =
  /(?:\+[1-9]\d{0,2}[ .-]+|\b(?:call|phone|tel(?:ephone)?|mobile|contact|whatsapp)\s*[:.]?\s*)\(?\d{2,4}\)?[ .-]+\d{2,4}(?:[ .-]+\d{3,5}|[0-9]{2,5})\b/iu;

export function redactTelephoneNumbers(text: string): string {
  return text
    .replaceAll(new RegExp(compactTelephone.source, 'giu'), '[redacted]')
    .replaceAll(new RegExp(formattedTelephone.source, 'giu'), '[redacted]');
}

export function containsPrivateText(text: string): boolean {
  return (
    /(?:\b(?:https?|ftp):\/\/|\bwww\.|<\/?[a-z][^>]*>)/iu.test(text) ||
    /@[\w.-]+\.[a-z]{2,}/iu.test(text) ||
    compactTelephone.test(text) ||
    formattedTelephone.test(text)
  );
}

const unknownFact = z.strictObject({ kind: z.literal('unknown') });
const wordingText = modelText(512);
export const workLocationValueSchema = z.discriminatedUnion('kind', [
  unknownFact,
  z.strictObject({ kind: z.literal('worldwide') }),
  z.strictObject({
    kind: z.literal('countries'),
    values: z.array(screeningCountry).min(1).max(64),
  }),
  z.strictObject({ kind: z.literal('wording'), text: wordingText }),
]);
export const timezoneValueSchema = z.discriminatedUnion('kind', [
  unknownFact,
  z.strictObject({ kind: z.literal('unrestricted') }),
  z.strictObject({
    kind: z.literal('offsets'),
    hours: z
      .array(z.number().min(-12).max(14))
      .min(1)
      .max(64)
      .refine((hours) => new Set(hours).size === hours.length),
  }),
]);
export const sourceWordingSchema = z.discriminatedUnion('kind', [
  unknownFact,
  z.strictObject({ kind: z.literal('stated'), text: wordingText }),
]);

const factSchemas = [
  z.strictObject({
    kind: z.literal('work_location'),
    segmentId: z.literal('work-location'),
    value: workLocationValueSchema,
  }),
  z.strictObject({
    kind: z.literal('timezone'),
    segmentId: z.literal('timezone'),
    value: timezoneValueSchema,
  }),
  z.strictObject({
    kind: z.literal('required_languages'),
    segmentId: z.literal('required-languages'),
    value: sourceWordingSchema,
  }),
  z.strictObject({
    kind: z.literal('contractual_eligibility'),
    segmentId: z.literal('contractual-eligibility'),
    value: sourceWordingSchema,
  }),
  z.strictObject({
    kind: z.literal('employment_types'),
    segmentId: z.literal('employment-types'),
    value: z.array(modelText(200)).max(64).nullable(),
  }),
  z.strictObject({
    kind: z.literal('employer_country'),
    segmentId: z.literal('employer-country'),
    value: z.discriminatedUnion('kind', [
      unknownFact,
      z.strictObject({ kind: z.literal('stated'), code: screeningCountry }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('posting_language'),
    segmentId: z.literal('posting-language'),
    value: z.discriminatedUnion('kind', [
      unknownFact,
      z.strictObject({
        kind: z.literal('stated'),
        code: profileLanguageSchema.shape.tag,
      }),
    ]),
  }),
] as const;

const profileModelText = screeningText.refine(
  (value) => !containsPrivateText(value),
);
const texts = z.array(profileModelText).max(16);
const compactDirectionSchema = z.strictObject({
  id: screeningId,
  responsibilities: z.array(profileModelText).min(1).max(16),
  technologyAliases: texts,
  contextTerms: texts,
});
const compactProfileSchema = z.strictObject({
  directions: z.strictObject({
    primary: z.array(compactDirectionSchema).max(16),
    additional: z.array(compactDirectionSchema).max(16),
  }),
  experience: z
    .array(
      z.strictObject({
        id: screeningId,
        tier: z.enum([
          'commercial_production',
          'independent',
          'portfolio',
          'training',
        ]),
        roleFamily: profileModelText,
        technologies: texts,
        capabilities: texts,
      }),
    )
    .max(32),
  transferableSkills: z
    .array(
      transferableSkillSchema.refine(
        ({ label }) => !containsPrivateText(label),
      ),
    )
    .max(32),
  work: z.strictObject({
    country: screeningCountry,
    authorization: z.array(authorizationSchema).max(16),
    arrangements: z.array(workModeSchema).max(3),
    employment: z.array(employmentModeSchema).max(4),
    hybridEligible: z.boolean().nullable(),
  }),
  seniorities: z.array(senioritySchema).max(4),
  languages: z.array(profileLanguageSchema).max(16),
  hardConstraints: z.array(hardConstraintSchema).max(16),
  softPreferences: z
    .array(
      softPreferenceSchema.refine((value) => {
        return (
          !('technologies' in value) ||
          value.technologies.every((text) => !containsPrivateText(text))
        );
      }),
    )
    .max(32),
});

const titleSegmentSchema = z.strictObject({
  field: z.literal('title'),
  segmentId: z.literal('title'),
  text: modelText(1_200),
});
const descriptionSegmentSchema = z.strictObject({
  field: z.literal('description'),
  segmentId,
  text: modelText(65_536),
});
export const screeningProjectedVacancySchema = z
  .strictObject({
    coverage: coverageSchema,
    segments: z
      .tuple([titleSegmentSchema])
      .rest(descriptionSegmentSchema)
      .refine(
        (segments) =>
          segments.length <= 257 &&
          segments.every((segment, index) => {
            if (segment.field === 'title') {
              return index === 0;
            }
            const previous = segments[index - 1];
            return (
              previous?.field === 'title' ||
              Number(segment.segmentId.slice(2)) >
                Number(previous?.segmentId.slice(2))
            );
          }),
      ),
    facts: z.tuple(factSchemas),
  })
  .refine(
    ({ coverage, segments }) => coverage !== 'missing' || segments.length === 1,
  );

export const screeningVacancyInputSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(
    z.strictObject({
      observation: vacancyObservationSchema,
      revision: revisionSchema,
    }),
  );
export const screeningInputSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(
    z.strictObject({
      contractVersion: z.literal(1),
      profile: compactProfileSchema,
      vacancy: screeningProjectedVacancySchema,
    }),
  );
export const screeningBasisIdentitySchema = z.strictObject({
  recordId: screeningHash,
  revision: revisionSchema,
  significantHash: screeningHash,
  observationHash: screeningHash,
  profile: candidateProfileIdentitySchema,
  inputHash: screeningHash,
});

const preparedSnapshots = new WeakMap<
  ScreeningBasisV1,
  Readonly<{
    profile: CandidateProfileV1;
    observation: VacancyObservation;
  }>
>();

export function recognizesScreeningBasis(basis: ScreeningBasisV1): boolean {
  return preparedSnapshots.has(basis);
}

export function boundObservation(
  basis: ScreeningBasisV1,
): VacancyObservation | undefined {
  return preparedSnapshots.get(basis)?.observation;
}

export function freezeScreeningData<T>(data: T): T {
  if (typeof data === 'object' && data !== null) {
    for (const value of Object.values(data)) {
      freezeScreeningData(value);
    }
    Object.freeze(data);
  }
  return data;
}

function compactDirection({ label: _label, ...visible }: Direction) {
  return visible;
}

function compactExperience({
  fromMonth: _from,
  toMonth: _to,
  ...visible
}: Experience) {
  return visible;
}

function compactProfile(profile: CandidateProfileV1): CompactProfileV1 {
  const { country, arrangements, authorization, employment } = profile.work;
  return {
    directions: {
      primary: profile.directions.primary.map(compactDirection),
      additional: profile.directions.additional.map(compactDirection),
    },
    experience: profile.experience.map(compactExperience),
    work: {
      country,
      arrangements,
      authorization,
      employment,
      hybridEligible: null,
    },
    transferableSkills: profile.transferableSkills,
    seniorities: profile.seniorities,
    languages: profile.languages,
    hardConstraints: profile.hardConstraints,
    softPreferences: profile.softPreferences,
  };
}

function projectedFacts(content: VacancyObservation['content']): SourceFact[] {
  const {
    workLocation,
    timezones,
    requiredLanguages,
    contractualEligibility,
    employmentTypes,
    employerCountry,
    postingLanguage,
  } = content;
  const unknown = { kind: 'unknown' } as const;
  const work =
    workLocation.kind === 'countries' &&
    workLocation.values.some(
      (code) => !screeningCountry.safeParse(code).success,
    )
      ? unknown
      : workLocation;
  return [
    { kind: 'work_location', segmentId: 'work-location', value: work },
    { kind: 'timezone', segmentId: 'timezone', value: timezones },
    {
      kind: 'required_languages',
      segmentId: 'required-languages',
      value: projectedWording(requiredLanguages),
    },
    {
      kind: 'contractual_eligibility',
      segmentId: 'contractual-eligibility',
      value: projectedWording(contractualEligibility),
    },
    {
      kind: 'employment_types',
      segmentId: 'employment-types',
      value: employmentTypes,
    },
    {
      kind: 'employer_country',
      segmentId: 'employer-country',
      value:
        employerCountry.kind === 'stated' &&
        screeningCountry.safeParse(employerCountry.code).success
          ? { kind: 'stated', code: employerCountry.code }
          : unknown,
    },
    {
      kind: 'posting_language',
      segmentId: 'posting-language',
      value:
        postingLanguage.kind === 'stated'
          ? { kind: 'stated', code: postingLanguage.code }
          : unknown,
    },
  ];
}

function projectedWording(
  value: VacancyObservation['content']['requiredLanguages'],
): SourceWording {
  if (value.kind === 'stated') {
    return { kind: 'stated', text: value.text };
  }
  return { kind: 'unknown' };
}

function contactOnly(text: string): boolean {
  const paragraph = text.trim();
  return (
    /^(?:contact|e-?mail)\s*:\s*[\w.+-]+@[\w.-]+\.[a-z]{2,}\s*$/iu.test(
      paragraph,
    ) ||
    compactTelephone.exec(paragraph)?.[0] === paragraph ||
    /^(?:contact|phone|tel(?:ephone)?|mobile|whatsapp)\s*:\s*(?:\+[1-9]\d{0,2}[ .-]+)?\(?\d{2,4}\)?[ .-]+\d{2,4}[ .-]+\d{3,5}$/iu.test(
      paragraph,
    )
  );
}

const publicUrlPattern =
  /\b(?:(?:https?|ftp):\/\/|www\.)[^\s<>()]+?(?=[.,;:!?"']*(?:[\s<>()]|$))/giu;
const publicEmailPattern = /(?:[\w.+-]+)?@[\w.-]+\.[a-z]{2,}/giu;

function sanitizePublicContacts(text: string): string {
  return text
    .replace(publicUrlPattern, '[url]')
    .replace(publicEmailPattern, '[email]');
}

export function projectScreeningVacancy(
  content: VacancyObservation['content'],
): Result<ScreeningInputV1['vacancy']> {
  const segments: ScreeningTextSegment[] = [
    { field: 'title', segmentId: 'title', text: content.title },
  ];
  if (content.description.text !== null) {
    for (const [index, paragraph] of content.description.text
      .split('\n\n')
      .entries()) {
      if (!/\S/u.test(paragraph) || contactOnly(paragraph)) {
        continue;
      }
      if (index >= 256) {
        return {
          kind: 'unresolved',
          problem: {
            code: 'projection_too_large',
            field: 'vacancy.description',
          },
        };
      }
      segments.push({
        field: 'description',
        segmentId: 'd-' + String(index + 1),
        text: sanitizePublicContacts(paragraph),
      });
    }
  }
  const projection = {
    coverage: content.description.coverage,
    segments,
    facts: projectedFacts(content),
  };
  if (!screeningProjectedVacancySchema.safeParse(projection).success) {
    return {
      kind: 'unresolved',
      problem: { code: 'unsafe_input', field: 'vacancy.content' },
    };
  }
  return { kind: 'ok', value: projection };
}

export function prepareScreeningBasis(
  profile: unknown,
  vacancy: unknown,
): Result<ScreeningBasisV1> {
  const parsedProfile = parseScreeningProfile(profile);
  if (parsedProfile.kind === 'unresolved') {
    return parsedProfile;
  }
  const parsedVacancy = screeningVacancyInputSchema.safeParse(vacancy);
  if (!parsedVacancy.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_vacancy', field: 'vacancy' },
    };
  }
  const { observation, revision } = parsedVacancy.data;
  const { content } = observation;
  const projected = projectScreeningVacancy(content);
  if (projected.kind !== 'ok') {
    return projected;
  }
  const inputCandidate: ScreeningInputV1 = {
    contractVersion: 1,
    profile: compactProfile(parsedProfile.value),
    vacancy: projected.value,
  };
  if (!screeningInputSchema.safeParse(inputCandidate).success) {
    return {
      kind: 'unresolved',
      problem: { code: 'unsafe_input', field: 'vacancy.content' },
    };
  }
  const basis = freezeScreeningData({
    identity: {
      recordId: observation.identity.recordId,
      revision,
      significantHash: hashIngestionJson(projectSignificantContent(content)),
      observationHash: hashIngestionJson(observation),
      profile: identityForProfile(parsedProfile.value),
      inputHash: hashIngestionJson(inputCandidate),
    },
    input: inputCandidate,
  }) as ScreeningBasisV1;
  preparedSnapshots.set(
    basis,
    freezeScreeningData({ profile: parsedProfile.value, observation }),
  );
  return { kind: 'ok', value: basis };
}
