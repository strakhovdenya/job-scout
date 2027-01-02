import {
  ashbyFiltersSchema,
  greenhouseFiltersSchema,
  leverBudgetsSchema,
  leverFiltersSchema,
  leverSiteSchema,
  sourcePolicySchema,
  sourceSettingsSchema,
  type SourcePolicy,
  type SourceSettings,
} from '../index.ts';
import { expect, it } from 'vitest';

const policy: SourcePolicy = {
  source: 'jobicy',
  revision: 'policy-fixture',
  references: ['https://jobicy.com/jobs-rss-feed'],
  verifiedOn: '2026-11-29',
  validUntil: '2026-12-06T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'unresolved',
  store: 'allowed',
  display: 'allowed',
  measure: 'blocked',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
  retention: 'jobicy_pilot',
  retainNonIdentifyingAggregates: false,
};

const settings: SourceSettings = {
  source: 'jobicy',
  enabled: false,
  policy,
  hostname: 'jobicy.com',
  feedEndpoint: 'https://jobicy.com/api/jobs',
  statusEndpoint: 'https://jobicy.com/api/jobs/status',
  filters: {
    count: 50,
    geo: 'germany,europe,anywhere',
    industry: 'engineering',
  },
  budgets: {
    maxPages: 2,
    maxRecords: 100,
    maxFeedAttempts: 4,
    maxStatusAttempts: 56,
    maxAttempts: 60,
    maxFeedBodyBytes: 4_194_304,
    maxStatusBodyBytes: 32_768,
    maxFeedBytes: 16_777_216,
    maxStatusBytes: 1_835_008,
    maxBytes: 18_612_224,
    maxElapsedMs: 210_000,
    feedElapsedMs: 30_000,
    attemptTimeoutMs: 4_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

it('accepts dated policy data independently of permission decisions', () => {
  expect(sourcePolicySchema.safeParse(policy)).toStrictEqual({
    success: true,
    data: policy,
  });
});

it.each([
  { name: 'empty references', change: { references: [] } },
  {
    name: 'too many references',
    change: { references: Array(5).fill(policy.references[0]) },
  },
  {
    name: 'non-HTTPS reference',
    change: { references: ['http://jobicy.com/jobs-rss-feed'] },
  },
  {
    name: 'non-official reference',
    change: { references: ['https://unrelated.example/terms'] },
  },
  {
    name: 'reference credentials',
    change: {
      references: ['https://fixture:fixture@jobicy.com/jobs-rss-feed'],
    },
  },
  { name: 'invalid verification date', change: { verifiedOn: '2026-02-30' } },
  {
    name: 'noncanonical instant',
    change: { validUntil: '2026-12-06T00:00:00+01:00' },
  },
  { name: 'empty revision', change: { revision: '' } },
  { name: 'long revision', change: { revision: 'r'.repeat(65) } },
  { name: 'public scope', change: { scope: 'public' } },
  { name: 'export allowed', change: { export: 'allowed' } },
  { name: 'AI allowed', change: { ai: 'allowed' } },
  { name: 'extra private key', change: { activation: 'synthetic' } },
])('rejects $name in the strict policy schema', ({ change }) => {
  expect(sourcePolicySchema.safeParse({ ...policy, ...change }).success).toBe(
    false,
  );
});

it('accepts the full Jobicy ceiling and an explicit null policy', () => {
  expect(sourceSettingsSchema.safeParse(settings)).toStrictEqual({
    success: true,
    data: settings,
  });
  const withoutPolicy = { ...settings, policy: null };
  expect(sourceSettingsSchema.safeParse(withoutPolicy)).toStrictEqual({
    success: true,
    data: withoutPolicy,
  });
});

it.each([
  { name: 'another hostname', change: { hostname: 'unrelated.example' } },
  {
    name: 'different feed endpoint',
    change: { feedEndpoint: 'https://jobicy.com/api/jobs?count=1' },
  },
  {
    name: 'different status endpoint',
    change: { statusEndpoint: 'https://jobicy.com/api/jobs' },
  },
  {
    name: 'smaller provider count',
    change: { filters: { ...settings.filters, count: 49 } },
  },
  {
    name: 'different geography',
    change: { filters: { ...settings.filters, geo: 'anywhere' } },
  },
  {
    name: 'different industry',
    change: { filters: { ...settings.filters, industry: 'design' } },
  },
  {
    name: 'additional query filter',
    change: { filters: { ...settings.filters, tag: 'developer' } },
  },
  {
    name: 'policy from a different source',
    change: { policy: { ...policy, source: 'himalayas' } },
  },
  { name: 'unknown source', change: { source: 'unexpected' } },
  { name: 'unknown settings property', change: { apiKey: 'synthetic' } },
])('rejects $name in the fixed Jobicy profile', ({ change }) => {
  expect(
    sourceSettingsSchema.safeParse({ ...settings, ...change }).success,
  ).toBe(false);
});

it.each([
  { maxPages: 3 },
  { maxRecords: 101 },
  { maxFeedAttempts: 5 },
  { maxStatusAttempts: 57 },
  { maxAttempts: 61 },
  { maxFeedBodyBytes: 4_194_305 },
  { maxStatusBodyBytes: 32_769 },
  { maxFeedBytes: 16_777_217 },
  { maxStatusBytes: 1_835_009 },
  { maxBytes: 18_612_225 },
  { maxElapsedMs: 210_001 },
  { feedElapsedMs: 30_001 },
  { attemptTimeoutMs: 15_001 },
  { maxRetainedRecords: 2_801 },
  { maxRetries: 2 },
])('rejects a hard ceiling violation %j', (change) => {
  expect(
    sourceSettingsSchema.safeParse({
      ...settings,
      budgets: { ...settings.budgets, ...change },
    }).success,
  ).toBe(false);
});

it.each([
  { maxPages: 0 },
  { maxRecords: 1.5 },
  { maxAttempts: Number.MAX_SAFE_INTEGER + 1 },
  { maxFeedBodyBytes: -1 },
  { minRequestSpacingMs: 0 },
  { confirmationIntervalMs: 0 },
  { maxElapsedMs: 29_999 },
  { maxAttempts: 59 },
  { maxBytes: 18_612_223 },
  { maxFeedBytes: 4_194_303 },
  { maxStatusBytes: 32_767 },
  { maxRetainedRecords: 101, maxStatusAttempts: 3 },
  { maxRetainedRecords: 100, maxStatusAttempts: 1 },
])('rejects invalid or mutually inconsistent budgets %j', (change) => {
  expect(
    sourceSettingsSchema.safeParse({
      ...settings,
      budgets: { ...settings.budgets, ...change },
    }).success,
  ).toBe(false);
});

it('accepts exactly two attempts per retained batch and both phase ceilings', () => {
  const budgets = {
    ...settings.budgets,
    maxPages: 1,
    maxRecords: 50,
    maxFeedAttempts: 2,
    maxStatusAttempts: 4,
    maxAttempts: 6,
    maxRetainedRecords: 101,
    maxFeedBodyBytes: 1_024,
    maxStatusBodyBytes: 1_024,
    maxFeedBytes: 2_048,
    maxStatusBytes: 4_096,
    maxBytes: 6_144,
  };

  expect(sourceSettingsSchema.safeParse({ ...settings, budgets }).success).toBe(
    true,
  );
});

const greenhousePolicy = {
  source: 'greenhouse',
  revision: 'greenhouse-policy-fixture',
  references: [
    'https://developers.greenhouse.io/job-board.html',
    'https://www.greenhouse.com/legal',
  ],
  verifiedOn: '2026-12-20',
  validUntil: '2027-06-01T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Greenhouse', url: 'https://www.greenhouse.com/' },
  retention: 'greenhouse_curated',
  retainNonIdentifyingAggregates: false,
} as const;

const greenhouseSettings = {
  source: 'greenhouse',
  enabled: true,
  policy: greenhousePolicy,
  hostname: 'boards-api.greenhouse.io',
  feedEndpoint: 'https://boards-api.greenhouse.io/v1/boards',
  filters: {
    boards: ['acmecloud', 'example-cloud_1'],
    departmentIncludeKeywords: ['engineering', 'platform'],
  },
  budgets: {
    maxPages: 100,
    maxRecords: 2_500,
    maxFeedAttempts: 200,
    maxStatusAttempts: 0,
    maxAttempts: 200,
    maxFeedBodyBytes: 4_194_304,
    maxStatusBodyBytes: 0,
    maxFeedBytes: 67_108_864,
    maxStatusBytes: 0,
    maxBytes: 67_108_864,
    maxElapsedMs: 360_000,
    feedElapsedMs: 300_000,
    attemptTimeoutMs: 15_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
} as const;

it('accepts valid greenhouse settings and budgets', () => {
  expect(sourcePolicySchema.safeParse(greenhousePolicy)).toStrictEqual({
    success: true,
    data: greenhousePolicy,
  });
  expect(sourceSettingsSchema.safeParse(greenhouseSettings)).toStrictEqual({
    success: true,
    data: greenhouseSettings,
  });

  const withoutKeywordsOrPolicy = {
    ...greenhouseSettings,
    policy: null,
    filters: { boards: ['a', `b${'c'.repeat(63)}`] },
  };
  expect(sourceSettingsSchema.safeParse(withoutKeywordsOrPolicy)).toStrictEqual(
    {
      success: true,
      data: withoutKeywordsOrPolicy,
    },
  );

  for (const reference of [
    'https://docs.greenhouse.io/job-board',
    'https://developers.greenhouse.io/job-board.html',
    'https://www.greenhouse.com/legal',
    'https://greenhouse.com/privacy',
    'https://boards.greenhouse.io/acmecloud',
    'https://job-boards.greenhouse.io/acmecloud',
  ]) {
    expect(
      sourcePolicySchema.safeParse({
        ...greenhousePolicy,
        references: [reference],
        attribution: { name: 'Greenhouse', url: reference },
      }).success,
      reference,
    ).toBe(true);
  }
});

it('rejects invalid greenhouse board tokens, duplicate boards, and non-official references', () => {
  for (const invalidBoards of [
    [],
    ['../other'],
    ['acme/jobs'],
    ['AcmeCloud'],
    ['acme cloud'],
    ['-acme'],
    ['_acme'],
    [''],
    ['a'.repeat(65)],
    ['acmecloud', 'acmecloud'],
    Array.from({ length: 101 }, (_, index) => `acme-${String(index)}`),
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...greenhouseSettings,
        filters: { ...greenhouseSettings.filters, boards: invalidBoards },
      }).success,
      JSON.stringify(invalidBoards.slice(0, 3)),
    ).toBe(false);
  }

  for (const policyChange of [
    { references: ['https://unrelated.example/greenhouse'] },
    { references: ['https://boards-api.eu.greenhouse.io/v1/boards'] },
    { attribution: { name: 'Other', url: 'https://unrelated.example/' } },
    { retention: 'jobicy_pilot' },
    { retention: 'himalayas_expiring' },
    { ai: 'allowed' },
    { export: 'allowed' },
  ]) {
    expect(
      sourcePolicySchema.safeParse({ ...greenhousePolicy, ...policyChange })
        .success,
      JSON.stringify(policyChange),
    ).toBe(false);
  }

  expect(
    sourcePolicySchema.safeParse({ ...policy, retention: 'greenhouse_curated' })
      .success,
  ).toBe(false);

  for (const settingsChange of [
    { hostname: 'boards-api.eu.greenhouse.io' },
    { feedEndpoint: 'https://boards-api.eu.greenhouse.io/v1/boards' },
    { policy },
    {
      filters: {
        ...greenhouseSettings.filters,
        departmentIncludeKeywords: ['   '],
      },
    },
    {
      filters: {
        ...greenhouseSettings.filters,
        departmentIncludeKeywords: Array.from(
          { length: 33 },
          (_, index) => `dept-${String(index)}`,
        ),
      },
    },
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...greenhouseSettings,
        ...settingsChange,
      }).success,
      JSON.stringify(settingsChange),
    ).toBe(false);
  }

  for (const budgetChange of [
    { maxPages: 101 },
    { maxRecords: 2_501 },
    { maxFeedAttempts: 201 },
    { maxStatusAttempts: 1 },
    { maxStatusBodyBytes: 1_024 },
    { maxStatusBytes: 1_024 },
    { maxFeedBodyBytes: 4_194_305 },
    { maxFeedBytes: 67_108_865 },
    { maxBytes: 67_108_865 },
    { maxElapsedMs: 360_001 },
    { feedElapsedMs: 300_001 },
    { attemptTimeoutMs: 15_001 },
    { minRequestSpacingMs: 999 },
    { maxRetainedRecords: 2_801 },
    { maxRetries: 2 },
    { feedElapsedMs: 300_000, maxElapsedMs: 299_999 },
    { maxFeedAttempts: 10, maxAttempts: 9 },
    { maxFeedBodyBytes: 2_048, maxFeedBytes: 1_024 },
    { maxFeedBytes: 2_048, maxBytes: 1_024 },
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...greenhouseSettings,
        budgets: { ...greenhouseSettings.budgets, ...budgetChange },
      }).success,
      JSON.stringify(budgetChange),
    ).toBe(false);
  }
});

it('validates optional Greenhouse Phase 2 filter and detail budget fields', () => {
  const greenhousePolicy: SourcePolicy = {
    source: 'greenhouse',
    revision: 'greenhouse-phase2-test-v1',
    references: ['https://developers.greenhouse.io/job-board.html'],
    verifiedOn: '2026-12-30',
    validUntil: '2027-06-30T00:00:00.000Z',
    scope: 'private_local',
    collect: 'allowed',
    status: 'allowed',
    store: 'allowed',
    display: 'allowed',
    measure: 'allowed',
    export: 'blocked',
    ai: 'blocked',
    attribution: { name: 'Greenhouse', url: 'https://boards.greenhouse.io/' },
    retention: 'greenhouse_curated',
    retainNonIdentifyingAggregates: false,
  };

  const baseGreenhouseSettings = {
    source: 'greenhouse' as const,
    enabled: true,
    policy: greenhousePolicy,
    hostname: 'boards-api.greenhouse.io' as const,
    feedEndpoint: 'https://boards-api.greenhouse.io/v1/boards' as const,
    filters: {
      boards: ['acmecloud'],
      departmentIncludeKeywords: ['engineering'],
    },
    budgets: {
      maxPages: 10,
      maxRecords: 500,
      maxFeedAttempts: 20,
      maxStatusAttempts: 0 as const,
      maxAttempts: 20,
      maxFeedBodyBytes: 4_194_304,
      maxStatusBodyBytes: 0 as const,
      maxFeedBytes: 67_108_864,
      maxStatusBytes: 0 as const,
      maxBytes: 67_108_864,
      maxElapsedMs: 360_000,
      feedElapsedMs: 300_000,
      attemptTimeoutMs: 15_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 2_800,
      confirmationIntervalMs: 86_400_000,
      maxRetries: 1 as const,
    },
  };

  // Accepts valid optional Phase 2 filters and maxDetailFetches
  expect(
    sourceSettingsSchema.safeParse({
      ...baseGreenhouseSettings,
      filters: {
        ...baseGreenhouseSettings.filters,
        departmentExcludeKeywords: ['recruiting', 'sales'],
        locationIncludeKeywords: ['germany', 'berlin', 'europe', 'remote'],
        titleExcludeKeywords: ['principal', 'architect', 'rf'],
      },
      budgets: {
        ...baseGreenhouseSettings.budgets,
        maxDetailFetches: 300,
      },
    }).success,
  ).toBe(true);

  // Rejects out-of-bounds Phase 2 filter arrays and maxDetailFetches
  for (const invalidFilter of [
    { departmentExcludeKeywords: ['   '] },
    {
      departmentExcludeKeywords: Array.from(
        { length: 33 },
        (_, index) => `dep-${String(index)}`,
      ),
    },
    { locationIncludeKeywords: [''] },
    {
      locationIncludeKeywords: Array.from(
        { length: 65 },
        (_, index) => `loc-${String(index)}`,
      ),
    },
    { titleExcludeKeywords: ['   '] },
    {
      titleExcludeKeywords: Array.from(
        { length: 301 },
        (_, index) => `title-${String(index)}`,
      ),
    },
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...baseGreenhouseSettings,
        filters: { ...baseGreenhouseSettings.filters, ...invalidFilter },
      }).success,
      JSON.stringify(invalidFilter),
    ).toBe(false);
  }

  for (const invalidDetailBudget of [0, -1, 501, 1.5]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...baseGreenhouseSettings,
        budgets: {
          ...baseGreenhouseSettings.budgets,
          maxDetailFetches: invalidDetailBudget,
        },
      }).success,
      String(invalidDetailBudget),
    ).toBe(false);
  }
});

it('validates optional titleIncludeKeywords in greenhouseFiltersSchema', () => {
  const baseFilters = {
    boards: ['acmecloud'],
  };

  // Backward compatibility: omitting titleIncludeKeywords remains valid
  expect(greenhouseFiltersSchema.safeParse(baseFilters).success).toBe(true);

  // Accepts empty array and up to 64 non-blank entries of <= 64 chars
  expect(
    greenhouseFiltersSchema.safeParse({
      ...baseFilters,
      titleIncludeKeywords: [],
    }).success,
  ).toBe(true);

  const maxKeywords = Array.from({ length: 64 }, (_, index) =>
    index === 0 ? 'a'.repeat(64) : `kw-${String(index)}`,
  );
  const parsedMax = greenhouseFiltersSchema.safeParse({
    ...baseFilters,
    titleIncludeKeywords: maxKeywords,
  });
  expect(parsedMax.success).toBe(true);
  if (parsedMax.success) {
    expect(
      (parsedMax.data as Record<string, unknown>).titleIncludeKeywords,
    ).toStrictEqual(maxKeywords);
  }

  expect(
    sourceSettingsSchema.safeParse({
      ...greenhouseSettings,
      filters: {
        ...greenhouseSettings.filters,
        titleIncludeKeywords: ['engineer', 'developer', 'full-stack'],
      },
    }).success,
  ).toBe(true);

  // Rejects blank entries, entries > 64 chars, and arrays > 64 entries
  for (const invalidKeywords of [
    [''],
    ['   '],
    ['engineer', '   '],
    ['a'.repeat(65)],
    Array.from({ length: 129 }, (_, index) => `kw-${String(index)}`),
  ]) {
    expect(
      greenhouseFiltersSchema.safeParse({
        ...baseFilters,
        titleIncludeKeywords: invalidKeywords,
      }).success,
      JSON.stringify(invalidKeywords.slice(0, 3)),
    ).toBe(false);
  }
});

it('validates Ashby source settings, policy, board names, and 8 MiB body budget', () => {
  const ashbyPolicy = {
    source: 'ashby',
    revision: 'ashby-policy-fixture-v1',
    references: [
      'https://developers.ashbyhq.com/docs/public-job-posting-api',
      'https://www.ashbyhq.com/legal/terms',
    ],
    verifiedOn: '2026-12-31',
    validUntil: '2027-06-01T00:00:00.000Z',
    scope: 'private_local',
    collect: 'allowed',
    status: 'allowed',
    store: 'allowed',
    display: 'allowed',
    measure: 'allowed',
    export: 'blocked',
    ai: 'blocked',
    attribution: { name: 'Ashby', url: 'https://www.ashbyhq.com/' },
    retention: 'ashby_curated',
    retainNonIdentifyingAggregates: false,
  } as const;

  const ashbySettings = {
    source: 'ashby',
    enabled: true,
    policy: ashbyPolicy,
    hostname: 'api.ashbyhq.com',
    feedEndpoint: 'https://api.ashbyhq.com/posting-api/job-board',
    filters: {
      boards: ['acme-cloud', 'Acme.IO', 'org_1'],
      departmentIncludeKeywords: ['engineering', 'platform', 'ai'],
      departmentExcludeKeywords: ['sales', 'recruiting'],
      locationIncludeKeywords: ['germany', 'berlin', 'europe', 'remote'],
      titleIncludeKeywords: ['engineer', 'developer'],
      titleExcludeKeywords: ['principal', 'architect'],
    },
    budgets: {
      maxPages: 100,
      maxRecords: 2_500,
      maxFeedAttempts: 200,
      maxStatusAttempts: 0,
      maxAttempts: 200,
      maxFeedBodyBytes: 8_388_608,
      maxStatusBodyBytes: 0,
      maxFeedBytes: 67_108_864,
      maxStatusBytes: 0,
      maxBytes: 67_108_864,
      maxElapsedMs: 360_000,
      feedElapsedMs: 300_000,
      attemptTimeoutMs: 15_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 2_800,
      confirmationIntervalMs: 86_400_000,
      maxRetries: 1,
    },
  } as const;

  expect(sourcePolicySchema.safeParse(ashbyPolicy)).toStrictEqual({
    success: true,
    data: ashbyPolicy,
  });
  expect(sourceSettingsSchema.safeParse(ashbySettings)).toStrictEqual({
    success: true,
    data: ashbySettings,
  });
  expect(
    sourceSettingsSchema.safeParse({ ...ashbySettings, policy: null }).success,
  ).toBe(true);

  // Accepts all official Ashby reference hosts
  for (const officialHost of [
    'developers.ashbyhq.com',
    'www.ashbyhq.com',
    'ashbyhq.com',
    'jobs.ashbyhq.com',
    'api.ashbyhq.com',
  ]) {
    expect(
      sourcePolicySchema.safeParse({
        ...ashbyPolicy,
        references: [`https://${officialHost}/docs`],
        attribution: { name: 'Ashby', url: `https://${officialHost}/` },
      }).success,
      officialHost,
    ).toBe(true);
  }

  // Rejects non-official references, wrong retention, or relaxed export/ai
  for (const invalidPolicyChange of [
    { references: ['https://unrelated.example/terms'] },
    { attribution: { name: 'Other', url: 'https://unrelated.example/' } },
    { retention: 'greenhouse_curated' },
    { retention: 'jobicy_pilot' },
    { export: 'allowed' },
    { ai: 'allowed' },
  ]) {
    expect(
      sourcePolicySchema.safeParse({ ...ashbyPolicy, ...invalidPolicyChange })
        .success,
      JSON.stringify(invalidPolicyChange),
    ).toBe(false);
  }

  // Rejects invalid endpoints, duplicate boards, and path-traversal board names
  for (const invalidBoard of [
    '',
    ' ',
    '../etc',
    'acme..cloud',
    'acme/board',
    'acme\\board',
    'acme?x=1',
    'acme#frag',
    'acme cloud',
    '.leadingdot',
    '-leadingdash',
    'a'.repeat(65),
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...ashbySettings,
        filters: { boards: [invalidBoard] },
      }).success,
      JSON.stringify(invalidBoard),
    ).toBe(false);
  }

  expect(
    sourceSettingsSchema.safeParse({
      ...ashbySettings,
      filters: { boards: ['acme-cloud', 'acme-cloud'] },
    }).success,
  ).toBe(false);

  expect(
    sourceSettingsSchema.safeParse({
      ...ashbySettings,
      filters: { boards: [] },
    }).success,
  ).toBe(false);

  expect(
    sourceSettingsSchema.safeParse({
      ...ashbySettings,
      filters: {
        boards: Array.from({ length: 101 }, (_, i) => `board-${String(i)}`),
      },
    }).success,
  ).toBe(false);

  expect(
    sourceSettingsSchema.safeParse({
      ...ashbySettings,
      hostname: 'boards-api.greenhouse.io',
    }).success,
  ).toBe(false);

  expect(
    sourceSettingsSchema.safeParse({
      ...ashbySettings,
      feedEndpoint: 'https://api.ashbyhq.com/posting-api/job-board?x=1',
    }).success,
  ).toBe(false);

  // Rejects budget ceiling violations (> 8 MiB body, non-zero status, inconsistent bounds)
  for (const invalidBudgetChange of [
    { maxFeedBodyBytes: 8_388_609 },
    { maxFeedBytes: 67_108_865 },
    { maxPages: 101 },
    { maxRecords: 2_501 },
    { maxStatusAttempts: 1 },
    { maxStatusBodyBytes: 1 },
    { maxRetries: 2 },
    { minRequestSpacingMs: 999 },
    { feedElapsedMs: 360_001, maxElapsedMs: 360_000 },
    { maxFeedBodyBytes: 8_388_608, maxFeedBytes: 4_194_304 },
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...ashbySettings,
        budgets: { ...ashbySettings.budgets, ...invalidBudgetChange },
      }).success,
      JSON.stringify(invalidBudgetChange),
    ).toBe(false);
  }
});

it('validates raised title keyword caps on greenhouse and ashby filters', () => {
  const maxIncludes = Array.from(
    { length: 128 },
    (_, index) => `role-${String(index)}`,
  );
  const maxExcludes = Array.from(
    { length: 300 },
    (_, index) => `exclude-${String(index)}`,
  );

  for (const schema of [greenhouseFiltersSchema, ashbyFiltersSchema]) {
    expect(
      schema.safeParse({
        boards: ['acme-cloud'],
        titleIncludeKeywords: maxIncludes,
        titleExcludeKeywords: maxExcludes,
      }).success,
    ).toBe(true);

    expect(
      schema.safeParse({
        boards: ['acme-cloud'],
        titleIncludeKeywords: [...maxIncludes, 'overflow'],
      }).success,
    ).toBe(false);

    expect(
      schema.safeParse({
        boards: ['acme-cloud'],
        titleExcludeKeywords: [...maxExcludes, 'overflow'],
      }).success,
    ).toBe(false);
  }
});

const leverPolicy = {
  source: 'lever',
  revision: 'lever-policy-fixture-v1',
  references: [
    'https://github.com/lever/postings-api',
    'https://www.lever.co/legal/terms-of-service',
  ],
  verifiedOn: '2027-01-01',
  validUntil: '2027-07-01T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Lever', url: 'https://www.lever.co/' },
  retention: 'lever_curated',
  retainNonIdentifyingAggregates: false,
} as const;

const leverBudgets = {
  maxPages: 100,
  maxRecords: 2_500,
  maxFeedAttempts: 200,
  maxStatusAttempts: 0,
  maxAttempts: 200,
  maxFeedBodyBytes: 8_388_608,
  maxStatusBodyBytes: 0,
  maxFeedBytes: 67_108_864,
  maxStatusBytes: 0,
  maxBytes: 67_108_864,
  maxElapsedMs: 360_000,
  feedElapsedMs: 300_000,
  attemptTimeoutMs: 15_000,
  minRequestSpacingMs: 1_000,
  maxRetainedRecords: 2_800,
  confirmationIntervalMs: 86_400_000,
  maxRetries: 1,
} as const;

const leverSettings = {
  source: 'lever',
  enabled: true,
  policy: leverPolicy,
  hostname: 'api.lever.co',
  feedEndpoint: 'https://api.lever.co/v0/postings',
  filters: {
    boards: ['acme-cloud', 'Acme.IO'],
    departmentIncludeKeywords: ['engineering', 'platform'],
    departmentExcludeKeywords: ['sales', 'recruiting'],
    locationIncludeKeywords: ['germany', 'berlin', 'europe', 'remote'],
    titleIncludeKeywords: ['engineer', 'developer'],
    titleExcludeKeywords: ['principal', 'architect'],
    seniorityExcludeKeywords: ['intern', 'director'],
  },
  budgets: leverBudgets,
} as const;

it('validates Lever source settings, policy, global and EU boards, and budgets', () => {
  expect(sourcePolicySchema.safeParse(leverPolicy)).toStrictEqual({
    success: true,
    data: leverPolicy,
  });
  expect(leverBudgetsSchema.safeParse(leverBudgets)).toStrictEqual({
    success: true,
    data: leverBudgets,
  });

  // Global-only Lever settings (without optional EU endpoint fields)
  expect(sourceSettingsSchema.safeParse(leverSettings)).toStrictEqual({
    success: true,
    data: leverSettings,
  });
  expect(
    sourceSettingsSchema.safeParse({ ...leverSettings, policy: null }).success,
  ).toBe(true);

  // EU-only Lever settings with explicit EU hostname and feedEndpoint
  const euOnlySettings = {
    ...leverSettings,
    euHostname: 'api.eu.lever.co',
    euFeedEndpoint: 'https://api.eu.lever.co/v0/postings',
    filters: {
      euBoards: ['acme-eu', 'Nordic_1'],
      seniorityExcludeKeywords: ['intern', 'vp'],
    },
  } as const;
  expect(sourceSettingsSchema.safeParse(euOnlySettings)).toStrictEqual({
    success: true,
    data: euOnlySettings,
  });

  // Mixed global + EU Lever settings up to 100 total boards
  const fiftyGlobal = Array.from(
    { length: 50 },
    (_, index) => `global-${String(index)}`,
  );
  const fiftyEu = Array.from(
    { length: 50 },
    (_, index) => `eu-${String(index)}`,
  );
  expect(
    sourceSettingsSchema.safeParse({
      ...leverSettings,
      euHostname: 'api.eu.lever.co',
      euFeedEndpoint: 'https://api.eu.lever.co/v0/postings',
      filters: {
        boards: fiftyGlobal,
        euBoards: fiftyEu,
        departmentIncludeKeywords: Array.from(
          { length: 32 },
          (_, index) => `dept-in-${String(index)}`,
        ),
        departmentExcludeKeywords: Array.from(
          { length: 32 },
          (_, index) => `dept-out-${String(index)}`,
        ),
        locationIncludeKeywords: Array.from(
          { length: 64 },
          (_, index) => `loc-${String(index)}`,
        ),
        titleIncludeKeywords: Array.from(
          { length: 128 },
          (_, index) => `title-in-${String(index)}`,
        ),
        titleExcludeKeywords: Array.from(
          { length: 300 },
          (_, index) => `title-out-${String(index)}`,
        ),
        seniorityExcludeKeywords: Array.from(
          { length: 64 },
          (_, index) => `level-${String(index)}`,
        ),
      },
    }).success,
  ).toBe(true);

  // Valid Lever site slugs including boundary length (1 and 64 chars)
  for (const validSite of [
    'a',
    'acme-cloud',
    'Acme.EU_1',
    `a${'b'.repeat(63)}`,
  ]) {
    expect(leverSiteSchema.safeParse(validSite).success, validSite).toBe(true);
  }

  // Accepts all official Lever reference and attribution URLs
  for (const officialUrl of [
    'https://github.com/lever/postings-api',
    'https://github.com/lever/postings-api/blob/master/README.md',
    'https://www.lever.co/legal/terms-of-service',
    'https://lever.co/privacy',
    'https://api.lever.co/v0/postings',
    'https://api.eu.lever.co/v0/postings',
    'https://jobs.lever.co/acme-cloud',
    'https://jobs.eu.lever.co/acme-eu',
    'https://hire.lever.co/legal',
  ]) {
    expect(
      sourcePolicySchema.safeParse({
        ...leverPolicy,
        references: [officialUrl],
        attribution: { name: 'Lever', url: officialUrl },
      }).success,
      officialUrl,
    ).toBe(true);
  }
});

it('rejects invalid Lever slugs, board counts, policy references, and budget ceilings', () => {
  // Invalid Lever site slugs (path traversal, separators, whitespace, length)
  for (const invalidSite of [
    '',
    ' ',
    '../etc',
    'acme..cloud',
    'acme/board',
    'acme\\board',
    'acme?x=1',
    'acme#frag',
    'acme cloud',
    '.leadingdot',
    '-leadingdash',
    'a'.repeat(65),
  ]) {
    expect(
      leverSiteSchema.safeParse(invalidSite).success,
      JSON.stringify(invalidSite),
    ).toBe(false);
    expect(
      leverFiltersSchema.safeParse({ boards: [invalidSite] }).success,
      JSON.stringify(invalidSite),
    ).toBe(false);
  }

  // Invalid board counts and duplicate slugs across global and EU arrays
  const fiftyOneGlobal = Array.from(
    { length: 51 },
    (_, index) => `global-${String(index)}`,
  );
  const fiftyEu = Array.from(
    { length: 50 },
    (_, index) => `eu-${String(index)}`,
  );
  for (const invalidFilters of [
    {},
    { boards: [] },
    { euBoards: [] },
    { boards: [], euBoards: [] },
    { boards: ['acme-cloud', 'acme-cloud'] },
    { euBoards: ['acme-eu', 'acme-eu'] },
    { boards: fiftyOneGlobal, euBoards: fiftyEu },
    {
      boards: ['acme-cloud'],
      seniorityExcludeKeywords: ['   '],
    },
    {
      boards: ['acme-cloud'],
      seniorityExcludeKeywords: Array.from(
        { length: 65 },
        (_, index) => `level-${String(index)}`,
      ),
    },
    {
      boards: ['acme-cloud'],
      departmentIncludeKeywords: Array.from(
        { length: 33 },
        (_, index) => `dept-${String(index)}`,
      ),
    },
  ]) {
    expect(
      leverFiltersSchema.safeParse(invalidFilters).success,
      JSON.stringify(invalidFilters),
    ).toBe(false);
  }

  // Invalid policy references (including third-party GitHub repos), retention, and scope/export/ai
  for (const invalidPolicyChange of [
    { references: ['https://unrelated.example/lever'] },
    { references: ['https://github.com/other-org/postings-api'] },
    { references: ['https://github.com/lever/other-repo'] },
    { references: ['https://evil.lever.co/docs'] },
    { attribution: { name: 'Other', url: 'https://unrelated.example/' } },
    { retention: 'ashby_curated' },
    { retention: 'greenhouse_curated' },
    { retention: 'jobicy_pilot' },
    { scope: 'public' },
    { export: 'allowed' },
    { ai: 'allowed' },
  ]) {
    expect(
      sourcePolicySchema.safeParse({ ...leverPolicy, ...invalidPolicyChange })
        .success,
      JSON.stringify(invalidPolicyChange),
    ).toBe(false);
  }

  expect(
    sourcePolicySchema.safeParse({ ...policy, retention: 'lever_curated' })
      .success,
  ).toBe(false);

  // Invalid endpoints or mismatched policy in sourceSettingsSchema
  for (const invalidSettingsChange of [
    { hostname: 'api.eu.lever.co' },
    { feedEndpoint: 'https://api.lever.co/v0/postings?mode=json' },
    { euHostname: 'jobs.eu.lever.co' },
    { euFeedEndpoint: 'https://api.eu.lever.co/v0/postings?mode=json' },
    { policy },
  ]) {
    expect(
      sourceSettingsSchema.safeParse({
        ...leverSettings,
        ...invalidSettingsChange,
      }).success,
      JSON.stringify(invalidSettingsChange),
    ).toBe(false);
  }

  // Budget ceiling violations and mutually inconsistent budgets
  for (const invalidBudgetChange of [
    { maxFeedBodyBytes: 8_388_609 },
    { maxFeedBytes: 201_326_593 },
    { maxBytes: 201_326_593 },
    { maxPages: 101 },
    { maxRecords: 2_501 },
    { maxFeedAttempts: 201 },
    { maxAttempts: 201 },
    { maxStatusAttempts: 1 },
    { maxStatusBodyBytes: 1 },
    { maxStatusBytes: 1 },
    { maxElapsedMs: 960_001 },
    { feedElapsedMs: 900_001 },
    { attemptTimeoutMs: 15_001 },
    { minRequestSpacingMs: 999 },
    { maxRetainedRecords: 2_801 },
    { maxRetries: 2 },
    { feedElapsedMs: 300_000, maxElapsedMs: 299_999 },
    { maxFeedAttempts: 20, maxAttempts: 19 },
    { maxFeedBodyBytes: 8_388_608, maxFeedBytes: 4_194_304 },
    { maxFeedBytes: 8_388_608, maxBytes: 4_194_304 },
  ]) {
    expect(
      leverBudgetsSchema.safeParse({
        ...leverBudgets,
        ...invalidBudgetChange,
      }).success,
      JSON.stringify(invalidBudgetChange),
    ).toBe(false);
  }
});
