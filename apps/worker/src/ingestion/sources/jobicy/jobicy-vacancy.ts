import {
  deriveRecordId,
  vacancyContentSchema,
  vacancyObservationSchema,
  type VacancyObservation,
} from '@job-scout/core';
import { z } from 'zod';
import type { FeedPageInput, ItemResult } from '../../config.ts';
import { normalizeDescription } from '../../description.ts';

const providerIdSchema = z.int().positive();
const itemSchema = z.object({
  id: z.unknown(),
  jobTitle: z.unknown().optional(),
  companyName: z.unknown().optional(),
  url: z.unknown().optional(),
  jobDescription: z.unknown().optional(),
  jobExcerpt: z.unknown().optional(),
  jobGeo: z.unknown().optional(),
  jobType: z.unknown().optional(),
  jobLevel: z.unknown().optional(),
  pubDate: z.unknown().optional(),
  language: z.unknown().optional(),
  employerCountry: z.unknown().optional(),
  applicationEmail: z.unknown().optional(),
  generalContactEmail: z.unknown().optional(),
});

const publicationDateSchema = z.iso.datetime({ offset: true });
const fields = vacancyContentSchema.shape;

function parsePublicationDate(input: unknown): string | null {
  const parsed = publicationDateSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const time = Date.parse(parsed.data);
  if (!Number.isFinite(time)) {
    return null;
  }
  const instant = new Date(time).toISOString();
  const validated =
    vacancyObservationSchema.shape.observedAt.safeParse(instant);
  return validated.success ? validated.data : null;
}

function parseListingUrl(input: unknown, hostname: string): string | null {
  const parsed = vacancyObservationSchema.shape.origin.shape.listingUrl
    .unwrap()
    .safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const url = new URL(parsed.data);
  if (url.hostname !== hostname || !/^\/jobs\/[^/]+\/?$/u.test(url.pathname)) {
    return null;
  }
  return parsed.data;
}

export function normalizedJobicyId(value: unknown): string | null {
  const parsed = providerIdSchema.safeParse(value);
  return parsed.success ? String(parsed.data) : null;
}

function isSupplied(value: unknown): boolean {
  return value !== null && value !== undefined;
}

export function normalizeJobicyVacancy(
  input: unknown,
  context: FeedPageInput<'jobicy'>,
): ItemResult {
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const job = parsed.data;
  const externalId = normalizedJobicyId(job.id);
  if (externalId === null) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const title = fields.title.safeParse(job.jobTitle);
  const employerName = fields.employerName.safeParse(job.companyName);
  if (!title.success || !employerName.success) {
    return { ok: false, diagnostic: 'invalid_required_text' };
  }

  const description = normalizeDescription(job.jobDescription, job.jobExcerpt);
  if (description === 'oversize_item') {
    return { ok: false, diagnostic: description };
  }

  const listingUrl = parseListingUrl(job.url, context.settings.hostname);
  const publishedAt = parsePublicationDate(job.pubDate);
  const geography = fields.locationText.unwrap().safeParse(job.jobGeo);
  const jobType = fields.employmentTypes.unwrap().safeParse(job.jobType);
  const jobLevel = fields.seniority.unwrap().safeParse([job.jobLevel]);
  const locationText = geography.success ? geography.data : null;
  const diagnostics: VacancyObservation['diagnostics'] = [];
  if (isSupplied(job.url) && listingUrl === null) {
    diagnostics.push('unsafe_listing_url');
  }
  if (isSupplied(job.pubDate) && publishedAt === null) {
    diagnostics.push('invalid_publication_date');
  }
  if (description.coverage === 'missing') {
    diagnostics.push('description_missing');
  }
  if (
    (isSupplied(job.jobGeo) && !geography.success) ||
    (isSupplied(job.jobType) && !jobType.success) ||
    (isSupplied(job.jobLevel) && !jobLevel.success) ||
    (isSupplied(job.jobDescription) &&
      typeof job.jobDescription !== 'string') ||
    (isSupplied(job.jobExcerpt) && typeof job.jobExcerpt !== 'string') ||
    isSupplied(job.language) ||
    isSupplied(job.employerCountry) ||
    isSupplied(job.applicationEmail) ||
    isSupplied(job.generalContactEmail)
  ) {
    diagnostics.push('invalid_optional_field');
  }

  const attribution = context.settings.policy?.attribution;
  const observation = vacancyObservationSchema.safeParse({
    identity: {
      source: 'jobicy',
      externalId,
      recordId: deriveRecordId('jobicy', externalId),
    },
    origin: {
      sourceName: attribution?.name ?? 'Jobicy',
      listingUrl,
      attributionUrl: attribution?.url ?? 'https://jobicy.com/',
      policyRevision: context.policyRevision,
      runId: context.runId,
    },
    observedAt: context.observedAt,
    content: {
      title: title.data,
      employerName: employerName.data,
      sourceEmployerKey: null,
      description,
      locationText,
      workLocation:
        locationText === null
          ? { kind: 'unknown' }
          : { kind: 'wording', text: locationText },
      timezones: { kind: 'unknown' },
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: jobType.success ? jobType.data : null,
      seniority:
        jobLevel.success && job.jobLevel !== 'Any' ? jobLevel.data : null,
      application: {
        destination:
          listingUrl === null ? null : { url: listingUrl, kind: 'aggregator' },
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
    publishedAt,
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics,
  });
  if (!observation.success) {
    return { ok: false, diagnostic: 'oversize_item' };
  }
  return { ok: true, observation: observation.data };
}
