import {
  deriveRecordId,
  vacancyContentSchema,
  vacancyObservationSchema,
  type VacancyContent,
  type VacancyObservation,
} from '@job-scout/core';
import { z } from 'zod';
import type { FeedPageInput, ItemResult } from '../../config.ts';
import { normalizeDescription } from '../../description.ts';

const guidSchema = z
  .string()
  .regex(
    /^https:\/\/himalayas\.app\/companies\/[A-Za-z0-9-]+\/jobs\/[A-Za-z0-9-]+$/u,
  );

const itemSchema = z.object({
  guid: z.unknown(),
  title: z.unknown().optional(),
  companyName: z.unknown().optional(),
  companySlug: z.unknown().optional(),
  description: z.unknown().optional(),
  excerpt: z.unknown().optional(),
  employmentType: z.unknown().optional(),
  seniority: z.unknown().optional(),
  locationRestrictions: z.unknown().optional(),
  timezoneRestrictions: z.unknown().optional(),
  pubDate: z.unknown().optional(),
  expiryDate: z.unknown().optional(),
  applicationLink: z.unknown().optional(),
});

const fields = vacancyContentSchema.shape;
const isoDateSchema = z.iso.datetime({ offset: true });
const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/u);

function parseTimestamp(input: unknown): string | null {
  let iso: string | null = null;
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    // Himalayas returns Unix timestamps in seconds; handle ms defensively.
    const ms = input >= 100_000_000_000 ? input : input * 1000;
    const date = new Date(ms);
    if (Number.isFinite(date.getTime())) {
      iso = date.toISOString();
    }
  } else if (typeof input === 'string') {
    const parsed = isoDateSchema.safeParse(input);
    if (parsed.success) {
      const time = Date.parse(parsed.data);
      if (Number.isFinite(time)) {
        iso = new Date(time).toISOString();
      }
    }
  }
  if (iso === null) {
    return null;
  }
  const validated = vacancyObservationSchema.shape.observedAt.safeParse(iso);
  return validated.success ? validated.data : null;
}

function parseApplicationLink(input: unknown, hostname: string): string | null {
  const parsed = vacancyObservationSchema.shape.origin.shape.listingUrl
    .unwrap()
    .safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const url = new URL(parsed.data);
  if (url.hostname !== hostname) {
    return null;
  }
  return parsed.data;
}

function parseLocationRestrictions(input: unknown): {
  workLocation: VacancyContent['workLocation'];
  locationText: string | null;
  invalid: boolean;
} {
  if (input === undefined || input === null) {
    return {
      workLocation: { kind: 'unknown' },
      locationText: null,
      invalid: false,
    };
  }
  if (!Array.isArray(input)) {
    return {
      workLocation: { kind: 'unknown' },
      locationText: null,
      invalid: true,
    };
  }
  if (input.length === 0) {
    return {
      workLocation: { kind: 'worldwide' },
      locationText: 'Worldwide',
      invalid: false,
    };
  }
  const values: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return {
        workLocation: { kind: 'unknown' },
        locationText: null,
        invalid: true,
      };
    }
    values.push(item.trim());
  }
  const joined = values.join(', ');
  const locationTextResult = fields.locationText.unwrap().safeParse(joined);
  const locationText = locationTextResult.success
    ? locationTextResult.data
    : null;
  if (
    values.length <= 64 &&
    values.every((value) => countryCodeSchema.safeParse(value).success)
  ) {
    return {
      workLocation: { kind: 'countries', values },
      locationText,
      invalid: !locationTextResult.success,
    };
  }
  if (locationText !== null) {
    return {
      workLocation: { kind: 'wording', text: locationText },
      locationText,
      invalid: false,
    };
  }
  return {
    workLocation: { kind: 'unknown' },
    locationText: null,
    invalid: true,
  };
}

function parseTimezoneRestrictions(input: unknown): {
  timezones: VacancyContent['timezones'];
  invalid: boolean;
} {
  if (input === undefined || input === null) {
    return { timezones: { kind: 'unknown' }, invalid: false };
  }
  if (!Array.isArray(input)) {
    return { timezones: { kind: 'unknown' }, invalid: true };
  }
  if (input.length === 0) {
    return { timezones: { kind: 'unrestricted' }, invalid: false };
  }
  const hours = new Set<number>();
  for (const item of input) {
    if (
      typeof item !== 'number' ||
      !Number.isFinite(item) ||
      item < -12 ||
      item > 14
    ) {
      return { timezones: { kind: 'unknown' }, invalid: true };
    }
    hours.add(item);
  }
  const validated = fields.timezones.safeParse({
    kind: 'offsets',
    hours: [...hours],
  });
  return validated.success
    ? { timezones: validated.data, invalid: false }
    : { timezones: { kind: 'unknown' }, invalid: true };
}

function parseStringList(input: unknown): {
  value: string[] | null;
  invalid: boolean;
} {
  if (input === undefined || input === null) {
    return { value: null, invalid: false };
  }
  const candidate = typeof input === 'string' ? [input] : input;
  const parsed = fields.employmentTypes.unwrap().safeParse(candidate);
  return parsed.success
    ? { value: parsed.data, invalid: false }
    : { value: null, invalid: true };
}

function isSupplied(value: unknown): boolean {
  return value !== null && value !== undefined;
}

export function normalizeHimalayasVacancy(
  input: unknown,
  context: FeedPageInput<'himalayas'>,
): ItemResult {
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const job = parsed.data;
  const externalIdResult = guidSchema.safeParse(job.guid);
  if (!externalIdResult.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const externalId = externalIdResult.data;
  const title = fields.title.safeParse(job.title);
  const employerName = fields.employerName.safeParse(job.companyName);
  if (!title.success || !employerName.success) {
    return { ok: false, diagnostic: 'invalid_required_text' };
  }

  const description = normalizeDescription(job.description, job.excerpt);
  if (description === 'oversize_item') {
    return { ok: false, diagnostic: description };
  }

  const applicationLink = parseApplicationLink(
    job.applicationLink,
    context.settings.hostname,
  );
  const listingUrl = applicationLink ?? externalId;
  const sourceUpdatedAt = parseTimestamp(job.pubDate);
  const expiresAt = parseTimestamp(job.expiryDate);
  const location = parseLocationRestrictions(job.locationRestrictions);
  const timezone = parseTimezoneRestrictions(job.timezoneRestrictions);
  const employmentTypes = parseStringList(job.employmentType);
  const seniority = parseStringList(job.seniority);
  const companySlug = fields.sourceEmployerKey
    .unwrap()
    .safeParse(job.companySlug);

  const diagnostics: VacancyObservation['diagnostics'] = [];
  if (isSupplied(job.applicationLink) && applicationLink === null) {
    diagnostics.push('unsafe_listing_url');
  }
  if (isSupplied(job.pubDate) && sourceUpdatedAt === null) {
    diagnostics.push('invalid_publication_date');
  }
  if (description.coverage === 'missing') {
    diagnostics.push('description_missing');
  }
  if (
    location.invalid ||
    timezone.invalid ||
    employmentTypes.invalid ||
    seniority.invalid ||
    (isSupplied(job.companySlug) && !companySlug.success) ||
    (isSupplied(job.expiryDate) && expiresAt === null) ||
    (isSupplied(job.description) && typeof job.description !== 'string') ||
    (isSupplied(job.excerpt) && typeof job.excerpt !== 'string')
  ) {
    diagnostics.push('invalid_optional_field');
  }

  const attribution = context.settings.policy?.attribution;
  const observation = vacancyObservationSchema.safeParse({
    identity: {
      source: 'himalayas',
      externalId,
      recordId: deriveRecordId('himalayas', externalId),
    },
    origin: {
      sourceName: attribution?.name ?? 'Himalayas',
      listingUrl,
      attributionUrl: attribution?.url ?? 'https://himalayas.app/',
      policyRevision: context.policyRevision,
      runId: context.runId,
    },
    observedAt: context.observedAt,
    content: {
      title: title.data,
      employerName: employerName.data,
      sourceEmployerKey: companySlug.success ? companySlug.data : null,
      description,
      locationText: location.locationText,
      workLocation: location.workLocation,
      timezones: timezone.timezones,
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: employmentTypes.value,
      seniority: seniority.value,
      application: {
        destination: { url: listingUrl, kind: 'aggregator' },
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
    // Himalayas documents pubDate as last update time (H3), not first publication.
    publishedAt: null,
    sourceUpdatedAt,
    expiresAt,
    diagnostics,
  });
  if (!observation.success) {
    return { ok: false, diagnostic: 'oversize_item' };
  }
  return { ok: true, observation: observation.data };
}
