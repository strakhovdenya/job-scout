import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sourceKeySchema, type SourceKey } from './attempt.ts';
import { ashbyBoardNameSchema, leverSiteSchema } from './source-settings.ts';
import {
  boundedUtf8,
  httpsUrlSchema,
  instantSchema,
  nonblankText,
} from './values.ts';

const DESCRIPTION_LIMIT_BYTES = 64 * 1024;
const OBSERVATION_LIMIT_BYTES = 160 * 1024;
const LIST_LIMIT = 64;

export type RecordId = string;

export function deriveRecordId(
  source: SourceKey,
  externalId: string,
): RecordId {
  return createHash('sha256')
    .update(JSON.stringify([source, externalId]), 'utf8')
    .digest('hex');
}

export const sourceIdentitySchema = z
  .strictObject({
    source: sourceKeySchema,
    externalId: boundedUtf8(2_048),
    recordId: z
      .string()
      .length(64)
      .regex(/^[a-f0-9]+$/u),
  })
  .refine(
    ({ source, externalId }) => {
      if (source === 'jobicy') {
        const id = Number(externalId);
        return Number.isSafeInteger(id) && id > 0 && String(id) === externalId;
      }
      if (source === 'greenhouse') {
        return /^[a-z0-9][a-z0-9_-]{0,63}:[1-9]\d{0,18}$/u.test(externalId);
      }
      if (source === 'ashby') {
        const separator = externalId.indexOf(':');
        if (separator <= 0 || separator >= externalId.length - 1) {
          return false;
        }
        const boardName = externalId.slice(0, separator);
        const jobId = externalId.slice(separator + 1);
        return (
          ashbyBoardNameSchema.safeParse(boardName).success &&
          /^\S+$/u.test(jobId)
        );
      }
      if (source === 'lever') {
        const separator = externalId.indexOf(':');
        if (separator <= 0 || separator >= externalId.length - 1) {
          return false;
        }
        const site = externalId.slice(0, separator);
        const jobId = externalId.slice(separator + 1);
        return leverSiteSchema.safeParse(site).success && /^\S+$/u.test(jobId);
      }
      return (
        !/\s/u.test(externalId) &&
        /^https:\/\/himalayas\.app\/companies\/[A-Za-z0-9-]+\/jobs\/[A-Za-z0-9-]+$/u.test(
          externalId,
        )
      );
    },
    { path: ['externalId'], error: 'Invalid source external ID' },
  )
  .refine(
    ({ source, externalId, recordId }) =>
      deriveRecordId(source, externalId) === recordId,
    { path: ['recordId'], error: 'Record ID must match source identity' },
  );
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

const unknownAssertion = z.strictObject({ kind: z.literal('unknown') });
const nonblankBytes = (limitBytes: number) =>
  boundedUtf8(limitBytes).refine((value) => /\S/u.test(value));

const descriptionSchema = z.discriminatedUnion('coverage', [
  z.strictObject({
    coverage: z.literal(['full_as_supplied', 'excerpt_only']),
    format: z.enum(['html', 'text']),
    original: nonblankBytes(DESCRIPTION_LIMIT_BYTES),
    text: nonblankBytes(DESCRIPTION_LIMIT_BYTES).refine(
      (value) =>
        !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(
          value.replaceAll(/[\n\t]/g, ''),
        ),
    ),
  }),
  z.strictObject({
    coverage: z.literal('missing'),
    format: z.null(),
    original: z.null(),
    text: z.null(),
  }),
]);

const countryCodeSchema = z
  .string()
  .length(2)
  .regex(/^[A-Z]{2}$/u);
const languageCodeSchema = z
  .string()
  .max(64)
  .refine((value) => {
    try {
      return Intl.getCanonicalLocales(value).length === 1;
    } catch {
      return false;
    }
  });

const wordingAssertion = z.discriminatedUnion('kind', [
  unknownAssertion,
  z.strictObject({
    kind: z.literal('stated'),
    text: nonblankBytes(512),
    field: nonblankText(64),
  }),
]);
const labelList = z.array(nonblankBytes(200)).max(LIST_LIMIT);
const locationText = nonblankBytes(512);

export const vacancyContentSchema = z.strictObject({
  title: nonblankText(300),
  employerName: nonblankText(200),
  sourceEmployerKey: nonblankText(200).nullable(),
  description: descriptionSchema,
  locationText: locationText.nullable(),
  workLocation: z.discriminatedUnion('kind', [
    unknownAssertion,
    z.strictObject({ kind: z.literal('wording'), text: locationText }),
    z.strictObject({
      kind: z.literal('countries'),
      values: z.array(countryCodeSchema).min(1).max(LIST_LIMIT),
    }),
    z.strictObject({ kind: z.literal('worldwide') }),
  ]),
  timezones: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal(['unknown', 'unrestricted']) }),
    z.strictObject({
      kind: z.literal('offsets'),
      hours: z
        .array(z.number().min(-12).max(14))
        .min(1)
        .max(LIST_LIMIT)
        .refine((hours) => new Set(hours).size === hours.length),
    }),
  ]),
  employerCountry: z.discriminatedUnion('kind', [
    unknownAssertion,
    z.strictObject({
      kind: z.literal('stated'),
      code: countryCodeSchema,
      field: nonblankText(64),
    }),
  ]),
  postingLanguage: z.discriminatedUnion('kind', [
    unknownAssertion,
    z.strictObject({
      kind: z.literal('stated'),
      code: languageCodeSchema,
      field: nonblankText(64),
    }),
  ]),
  requiredLanguages: wordingAssertion,
  contractualEligibility: wordingAssertion,
  employmentTypes: labelList.nullable(),
  seniority: labelList.nullable(),
  application: z.strictObject({
    destination: z
      .strictObject({
        url: httpsUrlSchema,
        kind: z.enum(['aggregator', 'employer_ats', 'unknown']),
      })
      .nullable(),
    applicationEmail: z.email().max(254).nullable(),
    generalContactEmail: z.email().max(254).nullable(),
  }),
});
export type VacancyContent = z.infer<typeof vacancyContentSchema>;

export const vacancyObservationSchema = z
  .strictObject({
    identity: sourceIdentitySchema,
    origin: z.strictObject({
      sourceName: nonblankText(200),
      listingUrl: httpsUrlSchema.nullable(),
      attributionUrl: httpsUrlSchema,
      policyRevision: nonblankText(64),
      runId: z.uuid(),
    }),
    observedAt: instantSchema,
    content: vacancyContentSchema,
    publishedAt: instantSchema.nullable(),
    sourceUpdatedAt: instantSchema.nullable(),
    expiresAt: instantSchema.nullable(),
    diagnostics: z
      .array(
        z.enum([
          'invalid_identity',
          'invalid_required_text',
          'invalid_optional_field',
          'invalid_publication_date',
          'unsafe_listing_url',
          'oversize_item',
          'description_missing',
        ]),
      )
      .max(16),
  })
  .refine(
    (observation) =>
      Buffer.byteLength(JSON.stringify(observation)) <= OBSERVATION_LIMIT_BYTES,
    'Observation exceeds the serialized size limit',
  );
export type VacancyObservation = z.infer<typeof vacancyObservationSchema>;
