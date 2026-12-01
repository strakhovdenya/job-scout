import { z } from 'zod';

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
  | { kind: 'unknown' | 'worldwide' }
  | { kind: 'countries'; values: readonly Country[] }
  | { kind: 'wording'; text: string };
export type TimezoneValue =
  | { kind: 'unknown' | 'unrestricted' }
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
export const screeningVacancyInputSchema = z.custom<ScreeningVacancyInputV1>(
  () => false,
);
export const screeningInputSchema = z.custom<ScreeningInputV1>(() => false);
export const screeningBasisIdentitySchema = z.custom<ScreeningBasisIdentityV1>(
  () => false,
);
export function prepareScreeningBasis(
  _profile: unknown,
  _vacancy: unknown,
): Result<ScreeningBasisV1> {
  throw new Error('not_implemented');
}
