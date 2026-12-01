import { z } from 'zod';

export type Id = string;
export type Text = string;
export type Country = string;
export type Sha256 = string;
export type SafeInt = number;
type Month = string;
type Cefr = 'A1' | 'A2' | 'B1' | 'B2' | 'C1' | 'C2';

export type ProblemCode =
  | 'invalid_profile'
  | 'unsupported_profile_version'
  | 'invalid_vacancy'
  | 'unsafe_input'
  | 'invalid_work_order'
  | 'binding_mismatch'
  | 'schema_violation'
  | 'invalid_evidence_basis'
  | 'projection_too_large'
  | 'invalid_script'
  | 'request_too_large'
  | 'request_contract_failure'
  | 'invalid_execution_budget'
  | 'cancelled'
  | 'timeout'
  | 'no_response'
  | 'empty_response'
  | 'invalid_json'
  | 'response_too_large'
  | 'multiple_final_events'
  | 'unexpected_output'
  | 'refused'
  | 'model_failure'
  | 'runner_initialization_failed'
  | 'runner_cleanup_failed'
  | 'runner_cleanup_timeout'
  | 'invalid_catalog'
  | 'command_budget'
  | 'case_not_due'
  | 'case_expired'
  | 'case_ineligible'
  | 'invalid_environment'
  | 'invalid_arguments';
export type SafeField =
  | 'profile'
  | 'profile.schemaVersion'
  | 'profile.profileRevision'
  | 'profile.directions'
  | 'profile.experience'
  | 'profile.transferableSkills'
  | 'profile.work'
  | 'profile.seniorities'
  | 'profile.languages'
  | 'profile.hardConstraints'
  | 'profile.softPreferences'
  | 'vacancy'
  | 'vacancy.identity'
  | 'vacancy.content'
  | 'vacancy.description'
  | 'request'
  | 'response'
  | 'evidence'
  | 'evaluation'
  | 'catalog'
  | 'environment'
  | 'arguments';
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

export const candidateProfileSchema = z.custom<CandidateProfileV1>(() => false);
export const candidateProfileIdentitySchema =
  z.custom<CandidateProfileIdentityV1>(() => false);
export function getCandidateProfileIdentity(
  _profile: unknown,
): Result<CandidateProfileIdentityV1> {
  throw new Error('not_implemented');
}
