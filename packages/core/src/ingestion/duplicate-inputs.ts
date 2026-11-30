import type { SourceKey } from './attempt.ts';
import type { SourceIdentity, VacancyContent } from './observation.ts';

export type EmployerTitle = readonly [
  employer: string,
  titleTokens: readonly string[],
];
export type Coverage = 'full_as_supplied' | 'excerpt_only';
export type CountryOrLanguage =
  readonly ['unknown'] | readonly ['stated', code: string, field: string];
export type Wording =
  readonly ['unknown'] | readonly ['stated', text: string, field: string];
export type Location =
  | readonly ['unknown']
  | readonly ['worldwide']
  | readonly ['wording', string]
  | readonly ['countries', readonly string[]];
export type Timezones =
  | readonly ['unknown']
  | readonly ['unrestricted']
  | readonly ['offsets', readonly number[]];
export type Labels = readonly string[] | null;
export type Destination =
  readonly ['aggregator' | 'employer_ats' | 'unknown', url: string] | null;
export type ReviewOrigin =
  | readonly [
      'german' | 'ukrainian' | 'other' | 'mixed' | null,
      'based_in' | 'founded_in' | 'both' | null,
    ]
  | null;

export type DuplicateProjectionV1 = readonly [
  'v1',
  SourceKey,
  EmployerTitle,
  sourceEmployerKey: string | null,
  description: readonly [Coverage, readonly string[]] | null,
  Destination,
  employerCountry: CountryOrLanguage,
  Location,
  Timezones,
  requiredLanguages: Wording,
  contractualEligibility: Wording,
  employmentTypes: Labels,
  seniority: Labels,
  ReviewOrigin,
];

export type SignificantProjectionV1 = readonly [
  'content-v1',
  title: string,
  employerName: string,
  sourceEmployerKey: string | null,
  description: readonly [Coverage, string] | null,
  locationText: string | null,
  Location,
  Timezones,
  employerCountry: CountryOrLanguage,
  postingLanguage: CountryOrLanguage,
  requiredLanguages: Wording,
  contractualEligibility: Wording,
  employmentTypes: Labels,
  seniority: Labels,
  application: readonly [
    Destination,
    applicationEmail: string | null,
    generalContactEmail: string | null,
  ],
];

export interface DuplicateReviewInput {
  revision: number;
  employerSegment: 'german' | 'ukrainian' | 'other' | 'unknown' | 'mixed';
  originBasis: 'based_in' | 'founded_in' | 'both' | 'unknown';
  employerEvidence: readonly {
    kind: 'vacancy_field' | 'employer_reference';
    fieldOrUrl: string;
    quote: string;
    observedAt: string;
  }[];
}

export interface DuplicateInputRecord {
  identity: SourceIdentity;
  content: VacancyContent;
  revision: number;
  review: DuplicateReviewInput | null;
}

export function deriveDuplicateKey(_content: VacancyContent): string {
  throw new Error('deriveDuplicateKey is a test-session scaffold');
}

export function projectDuplicateInputs(
  _record: DuplicateInputRecord,
): DuplicateProjectionV1 {
  throw new Error('projectDuplicateInputs is a test-session scaffold');
}

export function deriveDedupFingerprint(_record: DuplicateInputRecord): string {
  throw new Error('deriveDedupFingerprint is a test-session scaffold');
}
