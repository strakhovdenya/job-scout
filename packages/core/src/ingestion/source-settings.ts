import { z } from 'zod';
import { sourceKeySchema, type SourceKey } from './attempt.ts';
import { httpsUrlSchema, instantSchema, nonblankText } from './values.ts';

const policyDecisionSchema = z.enum(['allowed', 'blocked', 'unresolved']);

const GREENHOUSE_REFERENCE_HOSTS = new Set([
  'docs.greenhouse.io',
  'developers.greenhouse.io',
  'www.greenhouse.com',
  'greenhouse.com',
  'boards.greenhouse.io',
  'job-boards.greenhouse.io',
]);

const ASHBY_REFERENCE_HOSTS = new Set([
  'developers.ashbyhq.com',
  'www.ashbyhq.com',
  'ashbyhq.com',
  'jobs.ashbyhq.com',
  'api.ashbyhq.com',
]);

const LEVER_REFERENCE_HOSTS = new Set([
  'www.lever.co',
  'lever.co',
  'jobs.lever.co',
  'jobs.eu.lever.co',
  'api.lever.co',
  'api.eu.lever.co',
  'hire.lever.co',
]);

const EXPECTED_RETENTION: Readonly<Record<SourceKey, string>> = {
  jobicy: 'jobicy_pilot',
  himalayas: 'himalayas_expiring',
  greenhouse: 'greenhouse_curated',
  ashby: 'ashby_curated',
  lever: 'lever_curated',
};

function isOfficialReference(source: SourceKey, reference: string): boolean {
  const url = URL.parse(reference);
  if (url === null) {
    return false;
  }
  if (source === 'himalayas') {
    return url.hostname === 'himalayas.app';
  }
  if (source === 'greenhouse') {
    return GREENHOUSE_REFERENCE_HOSTS.has(url.hostname);
  }
  if (source === 'ashby') {
    return ASHBY_REFERENCE_HOSTS.has(url.hostname);
  }
  if (source === 'lever') {
    return (
      LEVER_REFERENCE_HOSTS.has(url.hostname) ||
      (url.hostname === 'github.com' &&
        /^\/lever\/postings-api(?:\/|$)/i.test(url.pathname))
    );
  }
  return (
    url.hostname === 'jobicy.com' ||
    url.hostname === 'jobi.cy' ||
    (url.hostname === 'github.com' &&
      /^\/jobicy\/remote-jobs-api(?:\/|$)/i.test(url.pathname))
  );
}

export const sourcePolicySchema = z
  .strictObject({
    source: sourceKeySchema,
    revision: nonblankText(64),
    references: z.array(httpsUrlSchema).min(1).max(4),
    verifiedOn: z.iso.date(),
    validUntil: instantSchema,
    scope: z.literal('private_local'),
    collect: policyDecisionSchema,
    status: policyDecisionSchema,
    store: policyDecisionSchema,
    display: policyDecisionSchema,
    measure: policyDecisionSchema,
    export: z.literal('blocked'),
    ai: z.literal('blocked'),
    attribution: z.strictObject({
      name: nonblankText(200),
      url: httpsUrlSchema,
    }),
    retention: z.enum([
      'jobicy_pilot',
      'himalayas_expiring',
      'greenhouse_curated',
      'ashby_curated',
      'lever_curated',
    ]),
    retainNonIdentifyingAggregates: z.boolean(),
  })
  .refine(
    ({ source, references }) =>
      references.every((reference) => isOfficialReference(source, reference)),
    { path: ['references'], error: 'Expected official source references' },
  )
  .refine(
    ({ source, attribution }) => isOfficialReference(source, attribution.url),
    {
      path: ['attribution', 'url'],
      error: 'Expected official source attribution',
    },
  )
  .refine(({ source, retention }) => retention === EXPECTED_RETENTION[source], {
    path: ['retention'],
    error: 'Retention must match the source',
  });

export type SourcePolicy = z.infer<typeof sourcePolicySchema>;

const MEBIBYTE = 1024 ** 2;
const STATUS_BATCH_SIZE = 100;
const positiveInt = z.int().positive();

export const jobicyBudgetsSchema = z
  .strictObject({
    maxPages: positiveInt.max(2),
    maxRecords: positiveInt.max(100),
    maxFeedAttempts: positiveInt.max(4),
    maxStatusAttempts: positiveInt.max(56),
    maxAttempts: positiveInt.max(60),
    maxFeedBodyBytes: positiveInt.max(4 * MEBIBYTE),
    maxStatusBodyBytes: positiveInt.max(32 * 1024),
    maxFeedBytes: positiveInt.max(16 * MEBIBYTE),
    maxStatusBytes: positiveInt.max(1.75 * MEBIBYTE),
    maxBytes: positiveInt.max(17.75 * MEBIBYTE),
    maxElapsedMs: positiveInt.max(210_000),
    feedElapsedMs: positiveInt.max(30_000),
    attemptTimeoutMs: positiveInt.max(15_000),
    minRequestSpacingMs: positiveInt.min(1_000),
    maxRetainedRecords: positiveInt.max(2_800),
    confirmationIntervalMs: positiveInt.max(86_400_000),
    maxRetries: z.literal(1),
  })
  .refine((budget) => {
    const statusBatches = Math.ceil(
      budget.maxRetainedRecords / STATUS_BATCH_SIZE,
    );
    const statusAttempts = statusBatches * (1 + budget.maxRetries);
    return (
      budget.feedElapsedMs <= budget.maxElapsedMs &&
      budget.maxStatusAttempts >= statusAttempts &&
      budget.maxFeedAttempts + budget.maxStatusAttempts <= budget.maxAttempts &&
      budget.maxFeedBodyBytes <= budget.maxFeedBytes &&
      statusAttempts * budget.maxStatusBodyBytes <= budget.maxStatusBytes &&
      budget.maxFeedBytes + budget.maxStatusBytes <= budget.maxBytes
    );
  }, 'Inconsistent Jobicy budgets');

export const jobicyFiltersSchema = z.strictObject({
  count: z.literal(50),
  geo: z.literal('germany,europe,anywhere'),
  industry: z.literal('engineering'),
});

export const himalayasBudgetsSchema = z
  .strictObject({
    maxPages: positiveInt.max(10),
    maxRecords: positiveInt.max(200),
    maxFeedAttempts: positiveInt.max(20),
    maxStatusAttempts: z.literal(0),
    maxAttempts: positiveInt.max(20),
    maxFeedBodyBytes: positiveInt.max(4 * MEBIBYTE),
    maxStatusBodyBytes: z.literal(0),
    maxFeedBytes: positiveInt.max(16 * MEBIBYTE),
    maxStatusBytes: z.literal(0),
    maxBytes: positiveInt.max(16 * MEBIBYTE),
    maxElapsedMs: positiveInt.max(210_000),
    feedElapsedMs: positiveInt.max(90_000),
    attemptTimeoutMs: positiveInt.max(30_000),
    minRequestSpacingMs: positiveInt.min(1_000),
    maxRetainedRecords: positiveInt.max(2_800),
    confirmationIntervalMs: positiveInt.max(86_400_000),
    maxRetries: z.literal(1),
  })
  .refine(
    (budget) =>
      budget.feedElapsedMs <= budget.maxElapsedMs &&
      budget.maxFeedAttempts <= budget.maxAttempts &&
      budget.maxFeedBodyBytes <= budget.maxFeedBytes &&
      budget.maxFeedBytes <= budget.maxBytes,
    'Inconsistent Himalayas budgets',
  );

export const himalayasFiltersSchema = z.strictObject({
  count: z.literal(20),
  q: nonblankText(100),
  country: z.string().regex(/^[A-Z]{2}$/u),
  sort: z.enum([
    'relevant',
    'recent',
    'salaryAsc',
    'salaryDesc',
    'nameAToZ',
    'nameZToA',
    'jobs',
  ]),
});

export const greenhouseBoardTokenSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);

export const greenhouseFiltersSchema = z.strictObject({
  boards: z
    .array(greenhouseBoardTokenSchema)
    .min(1)
    .max(100)
    .refine((boards) => new Set(boards).size === boards.length, {
      error: 'Duplicate Greenhouse board tokens are not allowed',
    }),
  departmentIncludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  departmentExcludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  titleIncludeKeywords: z.array(nonblankText(64)).max(128).optional(),
  titleExcludeKeywords: z.array(nonblankText(64)).max(300).optional(),
});

export const greenhouseBudgetsSchema = z
  .strictObject({
    maxPages: positiveInt.max(100),
    maxRecords: positiveInt.max(2_500),
    maxFeedAttempts: positiveInt.max(200),
    maxStatusAttempts: z.literal(0),
    maxAttempts: positiveInt.max(200),
    maxFeedBodyBytes: positiveInt.max(4 * MEBIBYTE),
    maxStatusBodyBytes: z.literal(0),
    maxFeedBytes: positiveInt.max(64 * MEBIBYTE),
    maxStatusBytes: z.literal(0),
    maxBytes: positiveInt.max(64 * MEBIBYTE),
    maxElapsedMs: positiveInt.max(360_000),
    feedElapsedMs: positiveInt.max(300_000),
    attemptTimeoutMs: positiveInt.max(15_000),
    minRequestSpacingMs: positiveInt.min(1_000),
    maxRetainedRecords: positiveInt.max(2_800),
    confirmationIntervalMs: positiveInt.max(86_400_000),
    maxRetries: z.literal(1),
    maxDetailFetches: positiveInt.max(500).optional(),
  })
  .refine(
    (budget) =>
      budget.feedElapsedMs <= budget.maxElapsedMs &&
      budget.maxFeedAttempts <= budget.maxAttempts &&
      budget.maxFeedBodyBytes <= budget.maxFeedBytes &&
      budget.maxFeedBytes <= budget.maxBytes,
    'Inconsistent Greenhouse budgets',
  );

export const ashbyBoardNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
  .refine((value) => !value.includes('..'), {
    error: 'Ashby board name must not contain path traversal segments',
  });

export const ashbyFiltersSchema = z.strictObject({
  boards: z
    .array(ashbyBoardNameSchema)
    .min(1)
    .max(100)
    .refine((boards) => new Set(boards).size === boards.length, {
      error: 'Duplicate Ashby board names are not allowed',
    }),
  departmentIncludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  departmentExcludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  titleIncludeKeywords: z.array(nonblankText(64)).max(128).optional(),
  titleExcludeKeywords: z.array(nonblankText(64)).max(300).optional(),
});

export const ashbyBudgetsSchema = z
  .strictObject({
    maxPages: positiveInt.max(100),
    maxRecords: positiveInt.max(2_500),
    maxFeedAttempts: positiveInt.max(200),
    maxStatusAttempts: z.literal(0),
    maxAttempts: positiveInt.max(200),
    maxFeedBodyBytes: positiveInt.max(8 * MEBIBYTE),
    maxStatusBodyBytes: z.literal(0),
    maxFeedBytes: positiveInt.max(64 * MEBIBYTE),
    maxStatusBytes: z.literal(0),
    maxBytes: positiveInt.max(64 * MEBIBYTE),
    maxElapsedMs: positiveInt.max(360_000),
    feedElapsedMs: positiveInt.max(300_000),
    attemptTimeoutMs: positiveInt.max(15_000),
    minRequestSpacingMs: positiveInt.min(1_000),
    maxRetainedRecords: positiveInt.max(2_800),
    confirmationIntervalMs: positiveInt.max(86_400_000),
    maxRetries: z.literal(1),
  })
  .refine(
    (budget) =>
      budget.feedElapsedMs <= budget.maxElapsedMs &&
      budget.maxFeedAttempts <= budget.maxAttempts &&
      budget.maxFeedBodyBytes <= budget.maxFeedBytes &&
      budget.maxFeedBytes <= budget.maxBytes,
    'Inconsistent Ashby budgets',
  );

export const leverSiteSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
  .refine((value) => !value.includes('..'), {
    error: 'Lever site slug must not contain path traversal segments',
  });

export const leverFiltersSchema = z
  .strictObject({
    boards: z
      .array(leverSiteSchema)
      .max(100)
      .refine((boards) => new Set(boards).size === boards.length, {
        error: 'Duplicate Lever global site slugs are not allowed',
      })
      .optional(),
    euBoards: z
      .array(leverSiteSchema)
      .max(100)
      .refine((boards) => new Set(boards).size === boards.length, {
        error: 'Duplicate Lever EU site slugs are not allowed',
      })
      .optional(),
    departmentIncludeKeywords: z.array(nonblankText(64)).max(32).optional(),
    departmentExcludeKeywords: z.array(nonblankText(64)).max(32).optional(),
    locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
    titleIncludeKeywords: z.array(nonblankText(64)).max(128).optional(),
    titleExcludeKeywords: z.array(nonblankText(64)).max(300).optional(),
    seniorityExcludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  })
  .refine(
    (filters) => {
      const total =
        (filters.boards?.length ?? 0) + (filters.euBoards?.length ?? 0);
      return total >= 1 && total <= 100;
    },
    {
      error:
        'Lever filters must configure between 1 and 100 total boards across boards and euBoards',
    },
  );

export const leverBudgetsSchema = z
  .strictObject({
    maxPages: positiveInt.max(100),
    maxRecords: positiveInt.max(2_500),
    maxFeedAttempts: positiveInt.max(200),
    maxStatusAttempts: z.literal(0),
    maxAttempts: positiveInt.max(200),
    maxFeedBodyBytes: positiveInt.max(8 * MEBIBYTE),
    maxStatusBodyBytes: z.literal(0),
    maxFeedBytes: positiveInt.max(192 * MEBIBYTE),
    maxStatusBytes: z.literal(0),
    maxBytes: positiveInt.max(192 * MEBIBYTE),
    maxElapsedMs: positiveInt.max(960_000),
    feedElapsedMs: positiveInt.max(900_000),
    attemptTimeoutMs: positiveInt.max(15_000),
    minRequestSpacingMs: positiveInt.min(1_000),
    maxRetainedRecords: positiveInt.max(2_800),
    confirmationIntervalMs: positiveInt.max(86_400_000),
    maxRetries: z.literal(1),
  })
  .refine(
    (budget) =>
      budget.feedElapsedMs <= budget.maxElapsedMs &&
      budget.maxFeedAttempts <= budget.maxAttempts &&
      budget.maxFeedBodyBytes <= budget.maxFeedBytes &&
      budget.maxFeedBytes <= budget.maxBytes,
    'Inconsistent Lever budgets',
  );

export const sourceSettingsSchema = z.discriminatedUnion('source', [
  z
    .strictObject({
      source: z.literal('jobicy'),
      enabled: z.boolean(),
      policy: sourcePolicySchema.nullable(),
      hostname: z.literal('jobicy.com'),
      feedEndpoint: z.literal('https://jobicy.com/api/jobs'),
      statusEndpoint: z.literal('https://jobicy.com/api/jobs/status'),
      filters: jobicyFiltersSchema,
      budgets: jobicyBudgetsSchema,
    })
    .refine(
      ({ source, policy }) => policy === null || policy.source === source,
      {
        path: ['policy', 'source'],
        error: 'Policy must match the configured source',
      },
    ),
  z
    .strictObject({
      source: z.literal('himalayas'),
      enabled: z.boolean(),
      policy: sourcePolicySchema.nullable(),
      hostname: z.literal('himalayas.app'),
      feedEndpoint: z.literal('https://himalayas.app/jobs/api/search'),
      filters: himalayasFiltersSchema,
      budgets: himalayasBudgetsSchema,
    })
    .refine(
      ({ source, policy }) => policy === null || policy.source === source,
      {
        path: ['policy', 'source'],
        error: 'Policy must match the configured source',
      },
    ),
  z
    .strictObject({
      source: z.literal('greenhouse'),
      enabled: z.boolean(),
      policy: sourcePolicySchema.nullable(),
      hostname: z.literal('boards-api.greenhouse.io'),
      feedEndpoint: z.literal('https://boards-api.greenhouse.io/v1/boards'),
      filters: greenhouseFiltersSchema,
      budgets: greenhouseBudgetsSchema,
    })
    .refine(
      ({ source, policy }) => policy === null || policy.source === source,
      {
        path: ['policy', 'source'],
        error: 'Policy must match the configured source',
      },
    ),
  z
    .strictObject({
      source: z.literal('ashby'),
      enabled: z.boolean(),
      policy: sourcePolicySchema.nullable(),
      hostname: z.literal('api.ashbyhq.com'),
      feedEndpoint: z.literal('https://api.ashbyhq.com/posting-api/job-board'),
      filters: ashbyFiltersSchema,
      budgets: ashbyBudgetsSchema,
    })
    .refine(
      ({ source, policy }) => policy === null || policy.source === source,
      {
        path: ['policy', 'source'],
        error: 'Policy must match the configured source',
      },
    ),
  z
    .strictObject({
      source: z.literal('lever'),
      enabled: z.boolean(),
      policy: sourcePolicySchema.nullable(),
      hostname: z.literal('api.lever.co'),
      feedEndpoint: z.literal('https://api.lever.co/v0/postings'),
      euHostname: z.literal('api.eu.lever.co').optional(),
      euFeedEndpoint: z
        .literal('https://api.eu.lever.co/v0/postings')
        .optional(),
      filters: leverFiltersSchema,
      budgets: leverBudgetsSchema,
    })
    .refine(
      ({ source, policy }) => policy === null || policy.source === source,
      {
        path: ['policy', 'source'],
        error: 'Policy must match the configured source',
      },
    ),
]);

export type SourceSettings = z.infer<typeof sourceSettingsSchema>;
