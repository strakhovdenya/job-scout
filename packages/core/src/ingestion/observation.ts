import type { z } from 'zod';
import type { SourceKey } from './attempt.ts';

export type RecordId = string;

export function deriveRecordId(
  _source: SourceKey,
  _externalId: string,
): RecordId {
  throw new Error('T1b record identity is pending implementation');
}

export declare const sourceIdentitySchema: z.ZodType<{
  source: SourceKey;
  externalId: string;
  recordId: RecordId;
}>;
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

export declare const vacancyContentSchema: z.ZodType<{
  title: string;
  employerName: string;
  sourceEmployerKey: string | null;
  description:
    | {
        coverage: 'full_as_supplied' | 'excerpt_only';
        format: 'html' | 'text';
        original: string;
        text: string;
      }
    | { coverage: 'missing'; format: null; original: null; text: null };
  locationText: string | null;
  workLocation:
    | { kind: 'unknown' }
    | { kind: 'wording'; text: string }
    | { kind: 'countries'; values: string[] }
    | { kind: 'worldwide' };
  timezones:
    { kind: 'unknown' | 'unrestricted' } | { kind: 'offsets'; hours: number[] };
  employerCountry:
    { kind: 'unknown' } | { kind: 'stated'; code: string; field: string };
  postingLanguage:
    { kind: 'unknown' } | { kind: 'stated'; code: string; field: string };
  requiredLanguages:
    { kind: 'unknown' } | { kind: 'stated'; text: string; field: string };
  contractualEligibility:
    { kind: 'unknown' } | { kind: 'stated'; text: string; field: string };
  employmentTypes: string[] | null;
  seniority: string[] | null;
  application: {
    destination: {
      url: string;
      kind: 'aggregator' | 'employer_ats' | 'unknown';
    } | null;
    applicationEmail: string | null;
    generalContactEmail: string | null;
  };
}>;
export type VacancyContent = z.infer<typeof vacancyContentSchema>;

export declare const vacancyObservationSchema: z.ZodType<{
  identity: SourceIdentity;
  origin: {
    sourceName: string;
    listingUrl: string | null;
    attributionUrl: string;
    policyRevision: string;
    runId: string;
  };
  observedAt: string;
  content: VacancyContent;
  publishedAt: string | null;
  sourceUpdatedAt: string | null;
  expiresAt: string | null;
  diagnostics: string[];
}>;
export type VacancyObservation = z.infer<typeof vacancyObservationSchema>;
