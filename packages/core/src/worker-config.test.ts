import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  candidateProfileSchema,
  loadWorkerJobEnv,
  screeningLimits,
  workerJobConfigSchema,
  workerPrefilterSchema,
  workerRunSummarySchema,
  type SourcePolicy,
  type SourceSettings,
} from './index.ts';

const syntheticProfile = z
  .object({ profile: candidateProfileSchema })
  .parse(
    JSON.parse(
      readFileSync(
        new URL('./test-fixtures/ranking/example.json', import.meta.url),
        'utf8',
      ),
    ),
  ).profile;

const validJobicyPolicy: SourcePolicy = {
  source: 'jobicy',
  revision: 'jobicy-prod-policy-v1',
  references: [
    'https://jobicy.com/terms-and-conditions',
    'https://jobicy.com/jobs-rss-feed',
  ],
  verifiedOn: '2026-12-01',
  validUntil: '2027-06-01T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
  retention: 'jobicy_pilot',
  retainNonIdentifyingAggregates: false,
};

const validJobicySettings: Extract<SourceSettings, { source: 'jobicy' }> = {
  source: 'jobicy',
  enabled: true,
  policy: validJobicyPolicy,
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
    maxFeedBodyBytes: 4 * 1024 ** 2,
    maxStatusBodyBytes: 32 * 1024,
    maxFeedBytes: 16 * 1024 ** 2,
    maxStatusBytes: 1.75 * 1024 ** 2,
    maxBytes: 17.75 * 1024 ** 2,
    maxElapsedMs: 210_000,
    feedElapsedMs: 30_000,
    attemptTimeoutMs: 10_000,
    minRequestSpacingMs: 1_000,
    maxRetainedRecords: 2_800,
    confirmationIntervalMs: 86_400_000,
    maxRetries: 1,
  },
};

const validHimalayasPolicy: SourcePolicy = {
  source: 'himalayas',
  revision: 'himalayas-prod-policy-v1',
  references: ['https://himalayas.app/terms'],
  verifiedOn: '2026-12-01',
  validUntil: '2027-06-01T00:00:00.000Z',
  scope: 'private_local',
  collect: 'allowed',
  status: 'allowed',
  store: 'allowed',
  display: 'allowed',
  measure: 'allowed',
  export: 'blocked',
  ai: 'blocked',
  attribution: { name: 'Himalayas', url: 'https://himalayas.app/' },
  retention: 'himalayas_expiring',
  retainNonIdentifyingAggregates: true,
};

const validHimalayasSettings: Extract<SourceSettings, { source: 'himalayas' }> =
  {
    source: 'himalayas',
    enabled: true,
    policy: validHimalayasPolicy,
    hostname: 'himalayas.app',
    feedEndpoint: 'https://himalayas.app/jobs/api/search',
    filters: {
      count: 20,
      q: 'typescript',
      country: 'DE',
      sort: 'recent',
    },
    budgets: {
      maxPages: 2,
      maxRecords: 40,
      maxFeedAttempts: 4,
      maxStatusAttempts: 0,
      maxAttempts: 4,
      maxFeedBodyBytes: 4 * 1024 ** 2,
      maxStatusBodyBytes: 0,
      maxFeedBytes: 16 * 1024 ** 2,
      maxStatusBytes: 0,
      maxBytes: 16 * 1024 ** 2,
      maxElapsedMs: 210_000,
      feedElapsedMs: 90_000,
      attemptTimeoutMs: 30_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 300,
      confirmationIntervalMs: 86_400_000,
      maxRetries: 1,
    },
  };

const validWorkerJobConfig = {
  schemaVersion: 1 as const,
  datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
  scopeId: 'prod-eu-worker',
  profile: syntheticProfile,
  sources: {
    jobicy: {
      enabled: true,
      settings: validJobicySettings,
      policy: validJobicyPolicy,
    },
    himalayas: {
      enabled: true,
      settings: validHimalayasSettings,
      policy: validHimalayasPolicy,
    },
  },
};

const baseLiveEnv = {
  JOBSCOUT_ENV: 'production',
  JOBSCOUT_PROVIDER_MODE: 'live_integration',
  GOOGLE_CLOUD_PROJECT: 'job-scout-prod-eu',
  JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '50',
  JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '250000',
  GEMINI_API_KEY: 'synthetic-gemini-api-key',
};

const baseOfflineEnv = {
  JOBSCOUT_ENV: 'local',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
};

describe('workerJobConfigSchema and loadWorkerJobEnv', () => {
  it('validates production worker config and rejects forbidden states', () => {
    const parsedConfig = workerJobConfigSchema.safeParse(validWorkerJobConfig);
    expect(parsedConfig.success).toBe(true);

    const jobicyOnly = workerJobConfigSchema.safeParse({
      ...validWorkerJobConfig,
      sources: {
        jobicy: validWorkerJobConfig.sources.jobicy,
      },
    });
    expect(jobicyOnly.success).toBe(true);

    // Rejects invalid UUID datasetId
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        datasetId: 'not-a-uuid',
      }).success,
    ).toBe(false);

    // Rejects blank scopeId
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        scopeId: '   ',
      }).success,
    ).toBe(false);

    // Rejects zero enabled sources (all omitted or all disabled)
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {},
      }).success,
    ).toBe(false);

    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          jobicy: {
            ...validWorkerJobConfig.sources.jobicy,
            enabled: false,
            settings: { ...validJobicySettings, enabled: false },
          },
          himalayas: {
            ...validWorkerJobConfig.sources.himalayas,
            enabled: false,
            settings: { ...validHimalayasSettings, enabled: false },
          },
        },
      }).success,
    ).toBe(false);

    // Rejects expired policy dates (validUntil <= verifiedOn)
    const expiredPolicy: SourcePolicy = {
      ...validJobicyPolicy,
      verifiedOn: '2026-12-20',
      validUntil: '2026-12-01T00:00:00.000Z',
    };
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          jobicy: {
            enabled: true,
            settings: { ...validJobicySettings, policy: expiredPolicy },
            policy: expiredPolicy,
          },
        },
      }).success,
    ).toBe(false);

    // loadWorkerJobEnv defaults in live_integration mode
    const defaultLive = loadWorkerJobEnv(baseLiveEnv);
    expect(defaultLive).toMatchObject({
      geminiApiKey: 'synthetic-gemini-api-key',
      configDocId: 'active',
      deadlineMs: screeningLimits.commandMs,
    });

    // Boundary deadline values: 60_000 (min) and 3_300_000 (max)
    expect(
      loadWorkerJobEnv({
        ...baseLiveEnv,
        JOBSCOUT_WORKER_DEADLINE_MS: '60000',
        JOBSCOUT_WORKER_CONFIG_DOC: 'staging',
      }),
    ).toMatchObject({
      configDocId: 'staging',
      deadlineMs: 60_000,
    });

    expect(
      loadWorkerJobEnv({
        ...baseLiveEnv,
        JOBSCOUT_WORKER_DEADLINE_MS: '3300000',
      }).deadlineMs,
    ).toBe(3_300_000);

    // Offline mode allows missing GEMINI_API_KEY
    expect(loadWorkerJobEnv(baseOfflineEnv)).toMatchObject({
      configDocId: 'active',
      deadlineMs: screeningLimits.commandMs,
    });

    // Rejects missing or blank GEMINI_API_KEY in live_integration
    expect(() =>
      loadWorkerJobEnv({
        ...baseLiveEnv,
        GEMINI_API_KEY: undefined,
      }),
    ).toThrow();

    expect(() =>
      loadWorkerJobEnv({
        ...baseLiveEnv,
        GEMINI_API_KEY: '   ',
      }),
    ).toThrow();

    // Rejects out-of-range and non-integer deadlines
    for (const invalidDeadline of [
      '59999',
      '3300001',
      '0',
      '-1000',
      '60000.5',
      'not-a-number',
    ]) {
      expect(
        () =>
          loadWorkerJobEnv({
            ...baseLiveEnv,
            JOBSCOUT_WORKER_DEADLINE_MS: invalidDeadline,
          }),
        invalidDeadline,
      ).toThrow();
    }

    // Rejects blank, path-traversal, or multi-segment config doc IDs
    for (const invalidDocId of [
      '   ',
      '..',
      '../other',
      'active/sub',
      'active\\sub',
      'Active Doc',
    ]) {
      expect(
        () =>
          loadWorkerJobEnv({
            ...baseLiveEnv,
            JOBSCOUT_WORKER_CONFIG_DOC: invalidDocId,
          }),
        invalidDocId,
      ).toThrow();
    }
  });

  it('accepts a valid workerJobConfig with greenhouse source enabled', () => {
    const validGreenhousePolicy = {
      source: 'greenhouse',
      revision: 'greenhouse-prod-policy-v1',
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

    const validGreenhouseSettings = {
      source: 'greenhouse',
      enabled: true,
      policy: validGreenhousePolicy,
      hostname: 'boards-api.greenhouse.io',
      feedEndpoint: 'https://boards-api.greenhouse.io/v1/boards',
      filters: {
        boards: ['acmecloud', 'example-platform'],
        departmentIncludeKeywords: ['engineering', 'software'],
      },
      budgets: {
        maxPages: 10,
        maxRecords: 500,
        maxFeedAttempts: 20,
        maxStatusAttempts: 0,
        maxAttempts: 20,
        maxFeedBodyBytes: 4 * 1024 ** 2,
        maxStatusBodyBytes: 0,
        maxFeedBytes: 32 * 1024 ** 2,
        maxStatusBytes: 0,
        maxBytes: 32 * 1024 ** 2,
        maxElapsedMs: 360_000,
        feedElapsedMs: 300_000,
        attemptTimeoutMs: 15_000,
        minRequestSpacingMs: 1_000,
        maxRetainedRecords: 2_800,
        confirmationIntervalMs: 86_400_000,
        maxRetries: 1,
      },
    } as const;

    const greenhouseEntry = {
      enabled: true,
      settings: validGreenhouseSettings,
      policy: validGreenhousePolicy,
    };

    // Greenhouse alone satisfies at-least-one-enabled source requirement
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: { greenhouse: greenhouseEntry },
      }).success,
    ).toBe(true);

    // Greenhouse alongside jobicy and himalayas
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ...validWorkerJobConfig.sources,
          greenhouse: greenhouseEntry,
        },
      }).success,
    ).toBe(true);

    // Rejects greenhouse disabled when no other source is enabled
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          greenhouse: {
            ...greenhouseEntry,
            enabled: false,
            settings: { ...validGreenhouseSettings, enabled: false },
          },
        },
      }).success,
    ).toBe(false);

    // Rejects expired greenhouse policy window (validUntil <= verifiedOn)
    const expiredGreenhousePolicy = {
      ...validGreenhousePolicy,
      verifiedOn: '2026-12-20',
      validUntil: '2026-12-01T00:00:00.000Z',
    };
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          greenhouse: {
            enabled: true,
            settings: {
              ...validGreenhouseSettings,
              policy: expiredGreenhousePolicy,
            },
            policy: expiredGreenhousePolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects mismatched source settings under sources.greenhouse
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          greenhouse: {
            enabled: true,
            settings: validJobicySettings,
            policy: validGreenhousePolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects duplicate board tokens in greenhouse settings
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          greenhouse: {
            enabled: true,
            settings: {
              ...validGreenhouseSettings,
              filters: { boards: ['acmecloud', 'acmecloud'] },
            },
            policy: validGreenhousePolicy,
          },
        },
      }).success,
    ).toBe(false);
  });

  it('validates optional prefilter and defaults prefilteredCount to 0', () => {
    // Backward compatibility: omitting prefilter still succeeds
    const withoutPrefilter =
      workerJobConfigSchema.safeParse(validWorkerJobConfig);
    expect(withoutPrefilter.success).toBe(true);

    // Accepts valid prefilter with titleExcludeKeywords and locationIncludeKeywords
    const withPrefilter = workerJobConfigSchema.safeParse({
      ...validWorkerJobConfig,
      prefilter: {
        titleExcludeKeywords: [
          'principal',
          'architect',
          'data scientist',
          'rf',
        ],
        locationIncludeKeywords: ['germany', 'berlin', 'europe', 'remote'],
      },
    });
    expect(withPrefilter.success).toBe(true);

    // Rejects invalid prefilter shapes (blank keyword, oversized arrays, unknown keys)
    for (const invalidPrefilter of [
      { titleExcludeKeywords: ['   '] },
      { locationIncludeKeywords: [''] },
      {
        titleExcludeKeywords: Array.from(
          { length: 301 },
          (_, index) => `kw-${String(index)}`,
        ),
      },
      {
        locationIncludeKeywords: Array.from(
          { length: 65 },
          (_, index) => `loc-${String(index)}`,
        ),
      },
      { titleExcludeKeywords: ['principal'], regex: '.*' },
    ]) {
      expect(
        workerJobConfigSchema.safeParse({
          ...validWorkerJobConfig,
          prefilter: invalidPrefilter,
        }).success,
        JSON.stringify(invalidPrefilter),
      ).toBe(false);
    }

    // Backward compatibility: workerRunSummary without prefilteredCount defaults to 0
    const baseSummary = {
      runId: '33333333-3333-4333-8333-333333333333',
      datasetId: '11111111-1111-4111-8111-111111111111',
      scopeId: 'prod-eu-worker',
      startedAt: '2026-12-30T10:00:00.000Z',
      endedAt: '2026-12-30T10:05:00.000Z',
      status: 'completed' as const,
      sources: ['greenhouse' as const],
      fetchedCount: 10,
      deduplicatedCount: 10,
      rankedCount: 5,
      reusedCount: 2,
      unrankedCount: 0,
      verdictCounts: { apply: 1, maybe: 2, skip: 4 },
      interrupted: false,
      errorCode: null,
    };

    const legacyParsed = workerRunSummarySchema.safeParse(baseSummary);
    expect(legacyParsed.success).toBe(true);
    if (legacyParsed.success) {
      expect(
        (legacyParsed.data as Record<string, unknown>).prefilteredCount,
      ).toBe(0);
    }

    const explicitParsed = workerRunSummarySchema.safeParse({
      ...baseSummary,
      prefilteredCount: 3,
    });
    expect(explicitParsed.success).toBe(true);
    if (explicitParsed.success) {
      expect(
        (explicitParsed.data as Record<string, unknown>).prefilteredCount,
      ).toBe(3);
    }

    expect(
      workerRunSummarySchema.safeParse({
        ...baseSummary,
        prefilteredCount: -1,
      }).success,
    ).toBe(false);
  });

  it('validates optional titleIncludeKeywords in workerPrefilterSchema and rejects oversized arrays', () => {
    // Backward compatibility: omitting titleIncludeKeywords parses cleanly
    expect(workerPrefilterSchema.safeParse({}).success).toBe(true);
    expect(
      workerPrefilterSchema.safeParse({
        titleExcludeKeywords: ['principal'],
      }).success,
    ).toBe(true);
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        prefilter: {
          titleExcludeKeywords: ['principal'],
          locationIncludeKeywords: ['germany'],
        },
      }).success,
    ).toBe(true);

    // Accepts empty array and up to 64 non-blank entries of <= 64 chars
    expect(
      workerPrefilterSchema.safeParse({ titleIncludeKeywords: [] }).success,
    ).toBe(true);

    const maxKeywords = Array.from({ length: 64 }, (_, index) =>
      index === 0 ? 'k'.repeat(64) : `role-${String(index)}`,
    );
    const parsedMax = workerPrefilterSchema.safeParse({
      titleIncludeKeywords: maxKeywords,
      titleExcludeKeywords: ['principal'],
      locationIncludeKeywords: ['germany', 'remote'],
    });
    expect(parsedMax.success).toBe(true);
    if (parsedMax.success) {
      expect(
        (parsedMax.data as Record<string, unknown>).titleIncludeKeywords,
      ).toStrictEqual(maxKeywords);
    }

    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        prefilter: {
          titleIncludeKeywords: ['engineer', 'developer'],
        },
      }).success,
    ).toBe(true);

    // Rejects blank entries, overlong entries, oversized arrays, and unknown keys
    for (const invalidPrefilter of [
      { titleIncludeKeywords: [''] },
      { titleIncludeKeywords: ['   '] },
      { titleIncludeKeywords: ['engineer', '   '] },
      { titleIncludeKeywords: ['k'.repeat(65)] },
      {
        titleIncludeKeywords: Array.from(
          { length: 129 },
          (_, index) => `role-${String(index)}`,
        ),
      },
      { titleIncludeKeywords: ['engineer'], regex: '.*' },
    ]) {
      expect(
        workerPrefilterSchema.safeParse(invalidPrefilter).success,
        JSON.stringify(invalidPrefilter),
      ).toBe(false);
    }
  });

  it('validates expanded centralized prefilter bounds and optional seniority and department fields', () => {
    const maxIncludes = Array.from(
      { length: 128 },
      (_, index) => `role-${String(index)}`,
    );
    const maxExcludes = Array.from(
      { length: 300 },
      (_, index) => `exclude-${String(index)}`,
    );
    const maxSeniorities = Array.from(
      { length: 64 },
      (_, index) => `level-${String(index)}`,
    );
    const maxDepartments = Array.from(
      { length: 32 },
      (_, index) => `dept-${String(index)}`,
    );

    const parsed = workerPrefilterSchema.safeParse({
      titleIncludeKeywords: maxIncludes,
      titleExcludeKeywords: maxExcludes,
      locationIncludeKeywords: ['germany', 'europe', 'remote'],
      seniorityExcludeKeywords: maxSeniorities,
      departmentIncludeKeywords: maxDepartments,
      departmentExcludeKeywords: maxDepartments,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.titleIncludeKeywords).toHaveLength(128);
      expect(parsed.data.titleExcludeKeywords).toHaveLength(300);
      expect(parsed.data.seniorityExcludeKeywords).toHaveLength(64);
      expect(parsed.data.departmentIncludeKeywords).toHaveLength(32);
      expect(parsed.data.departmentExcludeKeywords).toHaveLength(32);
    }

    // Backward compatibility: omitting all optional centralized fields remains valid
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        prefilter: {
          titleIncludeKeywords: ['software engineer'],
          titleExcludeKeywords: ['principal'],
        },
      }).success,
    ).toBe(true);

    // Rejects blank entries and oversized arrays on all centralized prefilter fields
    for (const invalidPrefilter of [
      {
        titleIncludeKeywords: Array.from(
          { length: 129 },
          (_, index) => `role-${String(index)}`,
        ),
      },
      {
        titleExcludeKeywords: Array.from(
          { length: 301 },
          (_, index) => `exclude-${String(index)}`,
        ),
      },
      { seniorityExcludeKeywords: ['   '] },
      {
        seniorityExcludeKeywords: Array.from(
          { length: 65 },
          (_, index) => `level-${String(index)}`,
        ),
      },
      { departmentIncludeKeywords: [''] },
      {
        departmentIncludeKeywords: Array.from(
          { length: 33 },
          (_, index) => `dept-${String(index)}`,
        ),
      },
      { departmentExcludeKeywords: ['   '] },
      {
        departmentExcludeKeywords: Array.from(
          { length: 33 },
          (_, index) => `dept-${String(index)}`,
        ),
      },
    ]) {
      expect(
        workerPrefilterSchema.safeParse(invalidPrefilter).success,
        JSON.stringify(invalidPrefilter),
      ).toBe(false);
    }
  });

  it('accepts ashby worker source configuration alone or alongside existing sources', () => {
    const validAshbyPolicy = {
      source: 'ashby' as const,
      revision: 'ashby-prod-policy-v1',
      references: [
        'https://developers.ashbyhq.com/docs/public-job-posting-api',
      ],
      verifiedOn: '2026-12-31',
      validUntil: '2027-06-01T00:00:00.000Z',
      scope: 'private_local' as const,
      collect: 'allowed' as const,
      status: 'allowed' as const,
      store: 'allowed' as const,
      display: 'allowed' as const,
      measure: 'allowed' as const,
      export: 'blocked' as const,
      ai: 'blocked' as const,
      attribution: { name: 'Ashby', url: 'https://www.ashbyhq.com/' },
      retention: 'ashby_curated' as const,
      retainNonIdentifyingAggregates: false,
    };

    const validAshbySettings = {
      source: 'ashby' as const,
      enabled: true,
      policy: validAshbyPolicy,
      hostname: 'api.ashbyhq.com' as const,
      feedEndpoint: 'https://api.ashbyhq.com/posting-api/job-board' as const,
      filters: {
        boards: ['acme-cloud'],
        departmentIncludeKeywords: ['engineering'],
      },
      budgets: {
        maxPages: 10,
        maxRecords: 500,
        maxFeedAttempts: 20,
        maxStatusAttempts: 0 as const,
        maxAttempts: 20,
        maxFeedBodyBytes: 8 * 1024 ** 2,
        maxStatusBodyBytes: 0 as const,
        maxFeedBytes: 32 * 1024 ** 2,
        maxStatusBytes: 0 as const,
        maxBytes: 32 * 1024 ** 2,
        maxElapsedMs: 360_000,
        feedElapsedMs: 300_000,
        attemptTimeoutMs: 15_000,
        minRequestSpacingMs: 1_000,
        maxRetainedRecords: 2_800,
        confirmationIntervalMs: 86_400_000,
        maxRetries: 1 as const,
      },
    };

    // Backward compatibility: existing config without ashby remains valid
    expect(workerJobConfigSchema.safeParse(validWorkerJobConfig).success).toBe(
      true,
    );

    // Accepts ashby as the sole enabled source
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ashby: {
            enabled: true,
            settings: validAshbySettings,
            policy: validAshbyPolicy,
          },
        },
      }).success,
    ).toBe(true);

    // Accepts ashby alongside existing sources
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ...validWorkerJobConfig.sources,
          ashby: {
            enabled: true,
            settings: validAshbySettings,
            policy: validAshbyPolicy,
          },
        },
      }).success,
    ).toBe(true);

    // Rejects ashby-only config when disabled
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ashby: {
            enabled: false,
            settings: { ...validAshbySettings, enabled: false },
            policy: validAshbyPolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects mismatched source policy under sources.ashby
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ashby: {
            enabled: true,
            settings: validAshbySettings,
            policy: validJobicyPolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects expired Ashby policy window (validUntil <= verifiedOn)
    const expiredAshbyPolicy = {
      ...validAshbyPolicy,
      verifiedOn: '2026-12-31',
      validUntil: '2026-12-01T00:00:00.000Z',
    };
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ashby: {
            enabled: true,
            settings: { ...validAshbySettings, policy: expiredAshbyPolicy },
            policy: expiredAshbyPolicy,
          },
        },
      }).success,
    ).toBe(false);
  });

  it('accepts worker job config with Lever source enabled', () => {
    const validLeverPolicy = {
      source: 'lever' as const,
      revision: 'lever-prod-policy-v1',
      references: [
        'https://github.com/lever/postings-api',
        'https://www.lever.co/legal/terms-of-service',
      ],
      verifiedOn: '2027-01-01',
      validUntil: '2027-07-01T00:00:00.000Z',
      scope: 'private_local' as const,
      collect: 'allowed' as const,
      status: 'allowed' as const,
      store: 'allowed' as const,
      display: 'allowed' as const,
      measure: 'allowed' as const,
      export: 'blocked' as const,
      ai: 'blocked' as const,
      attribution: { name: 'Lever', url: 'https://www.lever.co/' },
      retention: 'lever_curated' as const,
      retainNonIdentifyingAggregates: false,
    };

    const validLeverSettings = {
      source: 'lever' as const,
      enabled: true,
      policy: validLeverPolicy,
      hostname: 'api.lever.co' as const,
      feedEndpoint: 'https://api.lever.co/v0/postings' as const,
      euHostname: 'api.eu.lever.co' as const,
      euFeedEndpoint: 'https://api.eu.lever.co/v0/postings' as const,
      filters: {
        boards: ['acme-cloud'],
        euBoards: ['acme-eu'],
        departmentIncludeKeywords: ['engineering'],
        seniorityExcludeKeywords: ['intern'],
      },
      budgets: {
        maxPages: 10,
        maxRecords: 500,
        maxFeedAttempts: 20,
        maxStatusAttempts: 0 as const,
        maxAttempts: 20,
        maxFeedBodyBytes: 8 * 1024 ** 2,
        maxStatusBodyBytes: 0 as const,
        maxFeedBytes: 32 * 1024 ** 2,
        maxStatusBytes: 0 as const,
        maxBytes: 32 * 1024 ** 2,
        maxElapsedMs: 360_000,
        feedElapsedMs: 300_000,
        attemptTimeoutMs: 15_000,
        minRequestSpacingMs: 1_000,
        maxRetainedRecords: 2_800,
        confirmationIntervalMs: 86_400_000,
        maxRetries: 1 as const,
      },
    };

    // Backward compatibility: existing config without lever remains valid
    expect(workerJobConfigSchema.safeParse(validWorkerJobConfig).success).toBe(
      true,
    );

    // Accepts lever as the sole enabled source
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          lever: {
            enabled: true,
            settings: validLeverSettings,
            policy: validLeverPolicy,
          },
        },
      }).success,
    ).toBe(true);

    // Accepts lever alongside existing sources
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          ...validWorkerJobConfig.sources,
          lever: {
            enabled: true,
            settings: validLeverSettings,
            policy: validLeverPolicy,
          },
        },
      }).success,
    ).toBe(true);

    // Rejects lever-only config when disabled
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          lever: {
            enabled: false,
            settings: { ...validLeverSettings, enabled: false },
            policy: validLeverPolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects mismatched source policy under sources.lever
    expect(
      workerJobConfigSchema.safeParse({
        ...validWorkerJobConfig,
        sources: {
          lever: {
            enabled: true,
            settings: validLeverSettings,
            policy: validJobicyPolicy,
          },
        },
      }).success,
    ).toBe(false);

    // Rejects expired or non-advancing Lever policy window (validUntil <= verifiedOn)
    for (const invalidValidUntil of [
      '2027-01-01T00:00:00.000Z',
      '2026-12-31T23:59:59.000Z',
    ]) {
      const expiredLeverPolicy = {
        ...validLeverPolicy,
        verifiedOn: '2027-01-01',
        validUntil: invalidValidUntil,
      };
      expect(
        workerJobConfigSchema.safeParse({
          ...validWorkerJobConfig,
          sources: {
            lever: {
              enabled: true,
              settings: { ...validLeverSettings, policy: expiredLeverPolicy },
              policy: expiredLeverPolicy,
            },
          },
        }).success,
        invalidValidUntil,
      ).toBe(false);
    }
  });
});
