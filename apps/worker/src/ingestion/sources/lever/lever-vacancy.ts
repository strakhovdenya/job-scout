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

const DESCRIPTION_LIMIT_BYTES = 64 * 1024;
const leverJobIdSchema = z.string().trim().min(1).max(128);
const fields = vacancyContentSchema.shape;
const listingUrlSchema =
  vacancyObservationSchema.shape.origin.shape.listingUrl.unwrap();

const itemSchema = z.object({
  id: z.unknown(),
  text: z.unknown().optional(),
  categories: z.unknown().optional(),
  country: z.unknown().optional(),
  workplaceType: z.unknown().optional(),
  createdAt: z.unknown().optional(),
  descriptionPlain: z.unknown().optional(),
  description: z.unknown().optional(),
  lists: z.unknown().optional(),
  additionalPlain: z.unknown().optional(),
  additional: z.unknown().optional(),
  hostedUrl: z.unknown().optional(),
  applyUrl: z.unknown().optional(),
});

const categoriesSchema = z.object({
  commitment: z.unknown().optional(),
  department: z.unknown().optional(),
  team: z.unknown().optional(),
  location: z.unknown().optional(),
  allLocations: z.unknown().optional(),
  level: z.unknown().optional(),
});

const listSectionSchema = z.object({
  text: z.unknown().optional(),
  content: z.unknown().optional(),
});

function isSupplied(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function parseEpochMs(input: unknown): string | null {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input <= 0) {
    return null;
  }
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  const validated = vacancyObservationSchema.shape.observedAt.safeParse(
    date.toISOString(),
  );
  return validated.success ? validated.data : null;
}

function parseApplicationUrl(
  hostedUrl: unknown,
  applyUrl: unknown,
): string | null {
  const primary = listingUrlSchema.safeParse(hostedUrl);
  if (primary.success) {
    return primary.data;
  }
  const fallback = listingUrlSchema.safeParse(applyUrl);
  return fallback.success ? fallback.data : null;
}

function parseNonBlankStringArray(value: unknown): {
  values: string[] | null;
  invalid: boolean;
} {
  if (!isSupplied(value)) {
    return { values: null, invalid: false };
  }
  if (typeof value !== 'string') {
    return { values: null, invalid: true };
  }
  const trimmed = value.trim();
  return trimmed.length > 0
    ? { values: [trimmed], invalid: false }
    : { values: null, invalid: false };
}

function parseCategories(input: unknown): {
  data: z.infer<typeof categoriesSchema> | null;
  invalid: boolean;
} {
  if (!isSupplied(input)) {
    return { data: null, invalid: false };
  }
  const parsed = categoriesSchema.safeParse(input);
  if (!parsed.success) {
    return { data: null, invalid: true };
  }
  return { data: parsed.data, invalid: false };
}

function isUnspecified(value: string): boolean {
  return value.toLowerCase() === 'unspecified';
}

function parseLocation(
  categories: z.infer<typeof categoriesSchema> | null,
  country: unknown,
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
    if (trimmed.length === 0 || isUnspecified(trimmed)) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    parts.push(trimmed);
  };

  if (categories !== null) {
    if (isSupplied(categories.location)) {
      if (typeof categories.location === 'string') {
        pushUnique(categories.location);
      } else {
        invalid = true;
      }
    }
    if (isSupplied(categories.allLocations)) {
      if (Array.isArray(categories.allLocations)) {
        for (const entry of categories.allLocations) {
          if (typeof entry === 'string') {
            pushUnique(entry);
          } else {
            invalid = true;
          }
        }
      } else {
        invalid = true;
      }
    }
  }

  if (isSupplied(country)) {
    if (typeof country === 'string') {
      pushUnique(country);
    } else {
      invalid = true;
    }
  }

  if (isSupplied(workplaceType)) {
    if (typeof workplaceType === 'string') {
      const trimmed = workplaceType.trim();
      if (
        trimmed.length > 0 &&
        !isUnspecified(trimmed) &&
        !parts.some((part) =>
          part.toLowerCase().includes(trimmed.toLowerCase()),
        )
      ) {
        pushUnique(trimmed);
      }
    } else {
      invalid = true;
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

interface NormalizedSection {
  text: string;
  original: string;
  format: 'text' | 'html';
}

function normalizeSection(
  plain: unknown,
  html: unknown,
): { section: NormalizedSection | null; invalid: boolean; oversize: boolean } {
  const invalid =
    (isSupplied(plain) && typeof plain !== 'string') ||
    (isSupplied(html) && typeof html !== 'string');

  let candidate: string | undefined;
  if (typeof plain === 'string' && plain.trim().length > 0) {
    candidate = plain;
  } else if (typeof html === 'string') {
    candidate = html;
  }

  if (candidate === undefined) {
    return { section: null, invalid, oversize: false };
  }

  const normalized = normalizeDescription(candidate, undefined);
  if (normalized === 'oversize_item') {
    return { section: null, invalid, oversize: true };
  }
  if (normalized.coverage === 'missing') {
    return { section: null, invalid, oversize: false };
  }
  return {
    section: {
      text: normalized.text,
      original: normalized.original,
      format: normalized.format,
    },
    invalid,
    oversize: false,
  };
}

function normalizeLists(lists: unknown): {
  sections: NormalizedSection[];
  invalid: boolean;
  oversize: boolean;
} {
  if (!isSupplied(lists)) {
    return { sections: [], invalid: false, oversize: false };
  }
  if (!Array.isArray(lists)) {
    return { sections: [], invalid: true, oversize: false };
  }

  const sections: NormalizedSection[] = [];
  let invalid = false;

  for (const entry of lists) {
    const parsed = listSectionSchema.safeParse(entry);
    if (!parsed.success) {
      invalid = true;
      continue;
    }

    const { text: rawHeading, content: rawContent } = parsed.data;
    if (isSupplied(rawHeading) && typeof rawHeading !== 'string') {
      invalid = true;
    }
    if (isSupplied(rawContent) && typeof rawContent !== 'string') {
      invalid = true;
    }

    const heading = normalizeSection(rawHeading, undefined);
    if (heading.oversize) {
      return { sections: [], invalid, oversize: true };
    }
    const content = normalizeSection(undefined, rawContent);
    if (content.oversize) {
      return { sections: [], invalid, oversize: true };
    }

    const textParts: string[] = [];
    const originalParts: string[] = [];
    let format: 'text' | 'html' = 'text';

    if (heading.section !== null) {
      textParts.push(heading.section.text);
      originalParts.push(heading.section.original);
      if (heading.section.format === 'html') {
        format = 'html';
      }
    }
    if (content.section !== null) {
      textParts.push(content.section.text);
      originalParts.push(content.section.original);
      if (content.section.format === 'html') {
        format = 'html';
      }
    }

    if (textParts.length > 0) {
      sections.push({
        text: textParts.join('\n\n'),
        original: originalParts.join('\n\n'),
        format,
      });
    }
  }

  return { sections, invalid, oversize: false };
}

function buildCompositeDescription(job: z.infer<typeof itemSchema>): {
  description: VacancyContent['description'] | 'oversize_item';
  invalid: boolean;
} {
  const intro = normalizeSection(job.descriptionPlain, job.description);
  if (intro.oversize) {
    return { description: 'oversize_item', invalid: intro.invalid };
  }

  const lists = normalizeLists(job.lists);
  if (lists.oversize) {
    return {
      description: 'oversize_item',
      invalid: intro.invalid || lists.invalid,
    };
  }

  const closing = normalizeSection(job.additionalPlain, job.additional);
  if (closing.oversize) {
    return {
      description: 'oversize_item',
      invalid: intro.invalid || lists.invalid || closing.invalid,
    };
  }

  const invalid = intro.invalid || lists.invalid || closing.invalid;
  const sections: NormalizedSection[] = [];
  if (intro.section !== null) {
    sections.push(intro.section);
  }
  sections.push(...lists.sections);
  if (closing.section !== null) {
    sections.push(closing.section);
  }

  if (sections.length === 0) {
    return {
      description: {
        coverage: 'missing',
        format: null,
        original: null,
        text: null,
      },
      invalid,
    };
  }

  const text = sections.map((section) => section.text).join('\n\n');
  const original = sections.map((section) => section.original).join('\n\n');
  if (
    Buffer.byteLength(text) > DESCRIPTION_LIMIT_BYTES ||
    Buffer.byteLength(original) > DESCRIPTION_LIMIT_BYTES
  ) {
    return { description: 'oversize_item', invalid };
  }

  const format = sections.some((section) => section.format === 'html')
    ? 'html'
    : 'text';
  return {
    description: {
      coverage: 'full_as_supplied',
      format,
      original,
      text,
    },
    invalid,
  };
}

export function normalizeLeverVacancy(
  input: unknown,
  site: string,
  context: FeedPageInput<'lever'>,
): ItemResult {
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const job = parsed.data;
  const idResult = leverJobIdSchema.safeParse(job.id);
  if (!idResult.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const externalId = `${site}:${idResult.data}`;

  const title = fields.title.safeParse(job.text);
  if (!title.success) {
    return { ok: false, diagnostic: 'invalid_required_text' };
  }

  const destinationUrl = parseApplicationUrl(job.hostedUrl, job.applyUrl);
  if (destinationUrl === null) {
    return { ok: false, diagnostic: 'unsafe_listing_url' };
  }

  const composite = buildCompositeDescription(job);
  if (composite.description === 'oversize_item') {
    return { ok: false, diagnostic: 'oversize_item' };
  }

  const categories = parseCategories(job.categories);
  const location = parseLocation(
    categories.data,
    job.country,
    job.workplaceType,
  );
  const employmentTypes = parseNonBlankStringArray(categories.data?.commitment);
  const seniority = parseNonBlankStringArray(categories.data?.level);
  const publishedAt = parseEpochMs(job.createdAt);

  const diagnostics: VacancyObservation['diagnostics'] = [];
  if (isSupplied(job.createdAt) && publishedAt === null) {
    diagnostics.push('invalid_publication_date');
  }
  if (composite.description.coverage === 'missing') {
    diagnostics.push('description_missing');
  }
  if (
    composite.invalid ||
    categories.invalid ||
    location.invalid ||
    employmentTypes.invalid ||
    seniority.invalid
  ) {
    diagnostics.push('invalid_optional_field');
  }

  const attribution = context.settings.policy?.attribution;
  const observation = vacancyObservationSchema.safeParse({
    identity: {
      source: 'lever',
      externalId,
      recordId: deriveRecordId('lever', externalId),
    },
    origin: {
      sourceName: attribution?.name ?? 'Lever',
      listingUrl: destinationUrl,
      attributionUrl: attribution?.url ?? 'https://www.lever.co/',
      policyRevision: context.policyRevision,
      runId: context.runId,
    },
    observedAt: context.observedAt,
    content: {
      title: title.data,
      employerName: site,
      sourceEmployerKey: site,
      description: composite.description,
      locationText: location.locationText,
      workLocation: location.workLocation,
      timezones: { kind: 'unknown' },
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: employmentTypes.values,
      seniority: seniority.values,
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
