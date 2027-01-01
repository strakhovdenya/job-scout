import {
  deriveRecordId,
  vacancyContentSchema,
  vacancyObservationSchema,
  type VacancyContent,
  type VacancyObservation,
} from '@job-scout/core';
import { defaultTreeAdapter, parseFragment } from 'parse5';
import { z } from 'zod';
import type { FeedPageInput, ItemResult } from '../../config.ts';
import { normalizeDescription } from '../../description.ts';

const jobIdSchema = z.int().positive();
const isoDateSchema = z.iso.datetime({ offset: true });
const fields = vacancyContentSchema.shape;

const itemSchema = z.object({
  id: z.unknown(),
  title: z.unknown().optional(),
  company_name: z.unknown().optional(),
  location: z.unknown().optional(),
  absolute_url: z.unknown().optional(),
  content: z.unknown().optional(),
  departments: z.unknown().optional(),
  language: z.unknown().optional(),
  first_published: z.unknown().optional(),
  updated_at: z.unknown().optional(),
});

const locationObjectSchema = z.object({
  name: z.unknown().optional(),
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

function unescapeHtmlEntitiesOnce(value: string): string {
  if (!value.includes('&')) {
    return value;
  }
  const root = parseFragment(value);
  const parts: string[] = [];
  for (const node of root.childNodes) {
    if (defaultTreeAdapter.isTextNode(node)) {
      parts.push(node.value);
    }
  }
  return parts.length > 0 ? parts.join('') : value;
}

function parseLocation(input: unknown): {
  locationText: string | null;
  workLocation: VacancyContent['workLocation'];
  invalid: boolean;
} {
  if (input === undefined || input === null) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: false,
    };
  }
  const parsedObject = locationObjectSchema.safeParse(input);
  if (!parsedObject.success) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: true,
    };
  }
  const { name } = parsedObject.data;
  if (name === undefined || name === null) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: false,
    };
  }
  if (typeof name !== 'string') {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: true,
    };
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return {
      locationText: null,
      workLocation: { kind: 'unknown' },
      invalid: false,
    };
  }
  const validated = fields.locationText.unwrap().safeParse(trimmed);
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
    invalid: false,
  };
}

function parsePostingLanguage(input: unknown): {
  postingLanguage: VacancyContent['postingLanguage'];
  invalid: boolean;
} {
  if (input === undefined || input === null) {
    return { postingLanguage: { kind: 'unknown' }, invalid: false };
  }
  if (typeof input !== 'string') {
    return { postingLanguage: { kind: 'unknown' }, invalid: true };
  }
  const trimmed = input.trim().toLowerCase();
  if (trimmed.length === 0) {
    return { postingLanguage: { kind: 'unknown' }, invalid: false };
  }
  const validated = fields.postingLanguage.safeParse({
    kind: 'stated',
    code: trimmed,
    field: 'language',
  });
  return validated.success
    ? { postingLanguage: validated.data, invalid: false }
    : { postingLanguage: { kind: 'unknown' }, invalid: true };
}

function isSupplied(value: unknown): boolean {
  return value !== null && value !== undefined;
}

export function normalizeGreenhouseVacancy(
  input: unknown,
  boardToken: string,
  context: FeedPageInput<'greenhouse'>,
): ItemResult {
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const job = parsed.data;
  const idResult = jobIdSchema.safeParse(job.id);
  if (!idResult.success) {
    return { ok: false, diagnostic: 'invalid_identity' };
  }
  const externalId = `${boardToken}:${String(idResult.data)}`;

  const title = fields.title.safeParse(job.title);
  if (!title.success) {
    return { ok: false, diagnostic: 'invalid_required_text' };
  }

  const absoluteUrl = vacancyObservationSchema.shape.origin.shape.listingUrl
    .unwrap()
    .safeParse(job.absolute_url);
  if (!absoluteUrl.success) {
    return { ok: false, diagnostic: 'unsafe_listing_url' };
  }

  const companyNameParsed =
    typeof job.company_name === 'string'
      ? fields.employerName.safeParse(job.company_name.trim())
      : null;
  const employerName = companyNameParsed?.success
    ? companyNameParsed.data
    : boardToken;

  const contentInput =
    typeof job.content === 'string'
      ? unescapeHtmlEntitiesOnce(job.content)
      : undefined;
  const description = normalizeDescription(contentInput, undefined);
  if (description === 'oversize_item') {
    return { ok: false, diagnostic: description };
  }

  const location = parseLocation(job.location);
  const language = parsePostingLanguage(job.language);
  const publishedAt = parseTimestamp(job.first_published);
  const sourceUpdatedAt = parseTimestamp(job.updated_at);

  const diagnostics: VacancyObservation['diagnostics'] = [];
  if (isSupplied(job.first_published) && publishedAt === null) {
    diagnostics.push('invalid_publication_date');
  }
  if (description.coverage === 'missing') {
    diagnostics.push('description_missing');
  }
  if (
    location.invalid ||
    language.invalid ||
    (isSupplied(job.updated_at) && sourceUpdatedAt === null) ||
    (isSupplied(job.content) && typeof job.content !== 'string')
  ) {
    diagnostics.push('invalid_optional_field');
  }

  const attribution = context.settings.policy?.attribution;
  const observation = vacancyObservationSchema.safeParse({
    identity: {
      source: 'greenhouse',
      externalId,
      recordId: deriveRecordId('greenhouse', externalId),
    },
    origin: {
      sourceName: attribution?.name ?? 'Greenhouse',
      listingUrl: absoluteUrl.data,
      attributionUrl: attribution?.url ?? 'https://www.greenhouse.com/',
      policyRevision: context.policyRevision,
      runId: context.runId,
    },
    observedAt: context.observedAt,
    content: {
      title: title.data,
      employerName,
      sourceEmployerKey: boardToken,
      description,
      locationText: location.locationText,
      workLocation: location.workLocation,
      timezones: { kind: 'unknown' },
      employerCountry: { kind: 'unknown' },
      postingLanguage: language.postingLanguage,
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: null,
      seniority: null,
      application: {
        destination: { kind: 'employer_ats', url: absoluteUrl.data },
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
    publishedAt,
    sourceUpdatedAt,
    expiresAt: null,
    diagnostics,
  });
  if (!observation.success) {
    return { ok: false, diagnostic: 'oversize_item' };
  }
  return { ok: true, observation: observation.data };
}
