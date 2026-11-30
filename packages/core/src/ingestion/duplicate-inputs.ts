import type { SourceKey } from './attempt.ts';
import { hashIngestionJson } from './canonical-json.ts';
import type { SourceIdentity, VacancyContent } from './observation.ts';
import { httpsUrlSchema, instantSchema, nonblankText } from './values.ts';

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

function normalize(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\p{White_Space}+/gu, ' ')
    .replace(/^ | $/gu, '');
}

function lowercase(value: string): string {
  return normalize(normalize(value).toLowerCase());
}

function normalizeNullable(value: string | null): string | null {
  return value === null ? null : normalize(value);
}

function employerAndTitle(content: VacancyContent): EmployerTitle {
  const title = lowercase(content.title).replace(
    /[^\p{L}\p{M}\p{N}+#]+/gu,
    ' ',
  );
  return [lowercase(content.employerName), title.split(' ').filter(Boolean)];
}

function canonicalLabels(values: readonly string[]): readonly string[] {
  return [...new Set(values.map(normalize))].sort();
}

function labels(values: readonly string[] | null): Labels {
  return values === null ? null : canonicalLabels(values);
}

function countryOrLanguage(
  value: VacancyContent['employerCountry'] | VacancyContent['postingLanguage'],
): CountryOrLanguage {
  if (value.kind === 'unknown') {
    return ['unknown'];
  }
  return ['stated', value.code, normalize(value.field)];
}

function wording(value: VacancyContent['requiredLanguages']): Wording {
  if (value.kind === 'unknown') {
    return ['unknown'];
  }
  return ['stated', normalize(value.text), normalize(value.field)];
}

function location(value: VacancyContent['workLocation']): Location {
  switch (value.kind) {
    case 'unknown':
      return ['unknown'];
    case 'worldwide':
      return ['worldwide'];
    case 'wording':
      return ['wording', normalize(value.text)];
    case 'countries':
      return ['countries', canonicalLabels(value.values)];
  }
}

function timezones(value: VacancyContent['timezones']): Timezones {
  switch (value.kind) {
    case 'unknown':
      return ['unknown'];
    case 'unrestricted':
      return ['unrestricted'];
    case 'offsets':
      return ['offsets', [...new Set(value.hours)].sort((a, b) => a - b)];
  }
}

function destination(
  value: VacancyContent['application']['destination'],
): Destination {
  return value === null ? null : [value.kind, value.url];
}

const employerFieldSchema = nonblankText(64);

function hasReviewEvidence(
  item: DuplicateReviewInput['employerEvidence'][number],
): boolean {
  if (
    normalize(item.quote) === '' ||
    Buffer.byteLength(item.quote) > 512 ||
    !instantSchema.safeParse(item.observedAt).success
  ) {
    return false;
  }
  if (item.kind === 'vacancy_field') {
    return employerFieldSchema.safeParse(item.fieldOrUrl).success;
  }
  return httpsUrlSchema.safeParse(item.fieldOrUrl).success;
}

function reviewOrigin({
  review,
  revision,
}: DuplicateInputRecord): ReviewOrigin {
  if (
    review === null ||
    !Number.isSafeInteger(revision) ||
    revision <= 0 ||
    review.revision !== revision ||
    review.employerEvidence.length > 2 ||
    !review.employerEvidence.some(hasReviewEvidence)
  ) {
    return null;
  }
  const segment =
    review.employerSegment === 'unknown' ? null : review.employerSegment;
  const basis = review.originBasis === 'unknown' ? null : review.originBasis;
  return segment === null && basis === null ? null : [segment, basis];
}

export function deriveDuplicateKey(content: VacancyContent): string {
  return hashIngestionJson(employerAndTitle(content));
}

export function projectDuplicateInputs(
  record: DuplicateInputRecord,
): DuplicateProjectionV1 {
  const { content, identity } = record;
  const { description } = content;
  return [
    'v1',
    identity.source,
    employerAndTitle(content),
    normalizeNullable(content.sourceEmployerKey),
    description.coverage === 'missing'
      ? null
      : [
          description.coverage,
          description.text.split('\n\n').map(normalize).filter(Boolean),
        ],
    destination(content.application.destination),
    countryOrLanguage(content.employerCountry),
    location(content.workLocation),
    timezones(content.timezones),
    wording(content.requiredLanguages),
    wording(content.contractualEligibility),
    labels(content.employmentTypes),
    labels(content.seniority),
    reviewOrigin(record),
  ];
}

export function deriveDedupFingerprint(record: DuplicateInputRecord): string {
  return 'v1:' + hashIngestionJson(projectDuplicateInputs(record));
}

export const significantChangeFields = [
  'title',
  'employerName',
  'sourceEmployerKey',
  'description',
  'locationText',
  'workLocation',
  'timezones',
  'employerCountry',
  'postingLanguage',
  'requiredLanguages',
  'contractualEligibility',
  'employmentTypes',
  'seniority',
  'application',
] as const satisfies readonly (keyof VacancyContent)[];

export function projectSignificantContent(
  content: VacancyContent,
): SignificantProjectionV1 {
  const { description, application } = content;
  return [
    'content-v1',
    normalize(content.title),
    normalize(content.employerName),
    normalizeNullable(content.sourceEmployerKey),
    description.coverage === 'missing'
      ? null
      : [description.coverage, normalize(description.text)],
    normalizeNullable(content.locationText),
    location(content.workLocation),
    timezones(content.timezones),
    countryOrLanguage(content.employerCountry),
    countryOrLanguage(content.postingLanguage),
    wording(content.requiredLanguages),
    wording(content.contractualEligibility),
    labels(content.employmentTypes),
    labels(content.seniority),
    [
      destination(application.destination),
      application.applicationEmail,
      application.generalContactEmail,
    ],
  ];
}
