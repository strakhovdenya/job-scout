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

const ashbyJobIdSchema = z.string().trim().min(1).max(128);
const isoDateSchema = z.iso.datetime({ offset: true });
const fields = vacancyContentSchema.shape;
const listingUrlSchema =
  vacancyObservationSchema.shape.origin.shape.listingUrl.unwrap();

const itemSchema = z.object({
  id: z.unknown(),
  title: z.unknown().optional(),
  organizationName: z.unknown().optional(),
  department: z.unknown().optional(),
  team: z.unknown().optional(),
  location: z.unknown().optional(),
  secondaryLocations: z.unknown().optional(),
  workplaceType: z.unknown().optional(),
  isRemote: z.unknown().optional(),
  jobUrl: z.unknown().optional(),
  applyUrl: z.unknown().optional(),
  descriptionPlain: z.unknown().optional(),
  descriptionHtml: z.unknown().optional(),
  publishedAt: z.unknown().optional(),
});

const secondaryLocationSchema = z.object({
  location: z.unknown().optional(),
});

function parseTimestamp(input: unknown): string | null {
  if (typeof input !== 'string') {
    return null;
  }
  const parsed = isoDateSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const time = Date.parse(parsed.data);
  if (!Number.isFinite(time)) {
    return null;
  }
  const validated = vacancyObservationSchema.shape.observedAt.safeParse(
    new Date(time).toISOString(),
  );
  return validated.success ? validated.data : null;
}

function parseApplicationUrl(
  jobUrl: unknown,
  applyUrl: unknown,
): string | null {
  const primary = listingUrlSchema.safeParse(jobUrl);
  if (primary.success) {
    return primary.data;
  }
  const fallback = listingUrlSchema.safeParse(applyUrl);
  return fallback.success ? fallback.data : null;
}

function parseLocation(
  primaryLocation: unknown,
  secondaryLocations: unknown,
  workplaceType: unknown,
): {
  locationText: string | null;
  workLocation: VacancyContent['workLocation'];
  invalid: boolean;
} {
  const parts: string[] = [];
  const seen = new Set<string>();
  let invalid = false;

  const pushUnique = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    parts.push(trimmed);
  };

  if (primaryLocation !== undefined && primaryLocation !== null) {
    if (typeof primaryLocation === 'string') {
      pushUnique(primaryLocation);
    } else {
      invalid = true;
    }
  }

  if (secondaryLocations !== undefined && secondaryLocations !== null) {
    if (Array.isArray(secondaryLocations)) {
      for (const entry of secondaryLocations) {
        const parsed = secondaryLocationSchema.safeParse(entry);
        if (!parsed.success) {
          invalid = true;
          continue;
        }
        const value = parsed.data.location;
        if (value === undefined || value === null) {
          continue;
        }
        if (typeof value === 'string') {
          pushUnique(value);
        } else {
          invalid = true;
        }
      }
    } else {
      invalid = true;
    }
  }

  if (parts.length > 0 && typeof workplaceType === 'string') {
    const trimmed = workplaceType.trim();
    if (
      trimmed.length > 0 &&
      !parts.some((part) => part.toLowerCase().includes(trimmed.toLowerCase()))
    ) {
      pushUnique(trimmed);
    }
  }

  if (parts.length === 0) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid,
    };
  }

  const joined = parts.join('; ');
  const validated = fields.locationText.unwrap().safeParse(joined);
  if (!validated.success) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: true,
    };
  }

  return {
    locationText: validated.data,
    workLocation: { kind: 'wording', text: validated.data },
    invalid,
  };
}

function isSupplied(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function normalizeAshbyDescription(
  plain: unknown,
  html: unknown,
): ReturnType<typeof normalizeDescription> {
  if (typeof plain === 'string' && plain.trim().length > 0) {
    return normalizeDescription(plain, undefined);
  }
  if (typeof html === 'string') {
    return normalizeDescription(html, undefined);
  }
  return normalizeDescription(undefined, undefined);
}

export function normalizeAshbyVacancy(
  input: unknown,
  boardName: string,
  context: FeedPageInput<'ashby'>,
): ItemResult {
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const job = parsed.data;
  const idResult = ashbyJobIdSchema.safeParse(job.id);
  if (!idResult.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const externalId = `${boardName}:${idResult.data}`;

  const title = fields.title.safeParse(job.title);
  if (!title.success) {
    return { ok: false, diagnostic: 'invalid_required_text' };
  }

  const destinationUrl = parseApplicationUrl(job.jobUrl, job.applyUrl);
  if (destinationUrl === null) {
    return { ok: false, diagnostic: 'unsafe_listing_url' };
  }

  const orgNameParsed =
    typeof job.organizationName === 'string'
      ? fields.employerName.safeParse(job.organizationName.trim())
      : null;
  const employerName = orgNameParsed?.success ? orgNameParsed.data : boardName;

  const description = normalizeAshbyDescription(
    job.descriptionPlain,
    job.descriptionHtml,
  );
  if (description === 'oversize_item') {
    return { ok: false, diagnostic: description };
  }

  const location = parseLocation(
    job.location,
    job.secondaryLocations,
    job.workplaceType,
  );
  const publishedAt = parseTimestamp(job.publishedAt);

  const diagnostics: VacancyObservation['diagnostics'] = [];
  if (isSupplied(job.publishedAt) && publishedAt === null) {
    diagnostics.push('invalid_publication_date');
  }
  if (description.coverage === 'missing') {
    diagnostics.push('description_missing');
  }
  if (
    location.invalid ||
    (isSupplied(job.descriptionPlain) &&
      typeof job.descriptionPlain !== 'string') ||
    (isSupplied(job.descriptionHtml) && typeof job.descriptionHtml !== 'string')
  ) {
    diagnostics.push('invalid_optional_field');
  }

  const attribution = context.settings.policy?.attribution;
  const observation = vacancyObservationSchema.safeParse({
    identity: {
      source: 'ashby',
      externalId,
      recordId: deriveRecordId('ashby', externalId),
    },
    origin: {
      sourceName: attribution?.name ?? 'Ashby',
      listingUrl: destinationUrl,
      attributionUrl: attribution?.url ?? 'https://www.ashbyhq.com/',
      policyRevision: context.policyRevision,
      runId: context.runId,
    },
    observedAt: context.observedAt,
    content: {
      title: title.data,
      employerName,
      sourceEmployerKey: boardName,
      description,
      locationText: location.locationText,
      workLocation: location.workLocation,
      timezones: { kind: 'unknown' },
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: null,
      seniority: null,
      application: {
        destination: { kind: 'employer_ats', url: destinationUrl },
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
