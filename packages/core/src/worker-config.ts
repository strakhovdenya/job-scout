import { z } from 'zod';
import { sourceKeySchema } from './ingestion/attempt.ts';
import {
  sourcePolicySchema,
  sourceSettingsSchema,
  type SourcePolicy,
  type SourceSettings,
} from './ingestion/source-settings.ts';
import { instantSchema, nonblankText } from './ingestion/values.ts';
import { loadRuntimeConfig, RuntimeConfigError } from './runtime-config.ts';
import { candidateProfileSchema } from './screening/candidate-profile.ts';
import { screeningLimits } from './screening/limits.ts';

export const WORKER_DEADLINE_MIN_MS = 60_000;
export const WORKER_DEADLINE_MAX_MS = 3_300_000;
export const DEFAULT_WORKER_CONFIG_DOC_ID = 'active';

const WORKER_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const workerConfigDocIdSchema = z
  .string()
  .regex(
    WORKER_SLUG_PATTERN,
    'Must be a single-segment lowercase slug (a-z, 0-9, _, -, 1-64 chars)',
  );

function hasValidPolicyWindow(policy: SourcePolicy): boolean {
  const verifiedMs = Date.parse(policy.verifiedOn);
  const validUntilMs = Date.parse(policy.validUntil);
  return (
    Number.isFinite(verifiedMs) &&
    Number.isFinite(validUntilMs) &&
    validUntilMs > verifiedMs
  );
}

function createWorkerSourceEntrySchema(
  expectedSource: SourceSettings['source'],
) {
  return z
    .strictObject({
      enabled: z.boolean(),
      settings: sourceSettingsSchema,
      policy: sourcePolicySchema,
    })
    .refine((entry) => entry.settings.source === expectedSource, {
      path: ['settings', 'source'],
      error: `Expected ${expectedSource} source settings`,
    })
    .refine((entry) => entry.policy.source === expectedSource, {
      path: ['policy', 'source'],
      error: `Expected ${expectedSource} source policy`,
    })
    .refine((entry) => hasValidPolicyWindow(entry.policy), {
      path: ['policy', 'validUntil'],
      error: 'Source policy validUntil must be after verifiedOn',
    })
    .refine(
      (entry) =>
        entry.settings.policy === null ||
        hasValidPolicyWindow(entry.settings.policy),
      {
        path: ['settings', 'policy', 'validUntil'],
        error: 'Source settings policy validUntil must be after verifiedOn',
      },
    );
}

const workerSourcesSchema = z
  .strictObject({
    jobicy: createWorkerSourceEntrySchema('jobicy').optional(),
    himalayas: createWorkerSourceEntrySchema('himalayas').optional(),
    greenhouse: createWorkerSourceEntrySchema('greenhouse').optional(),
    ashby: createWorkerSourceEntrySchema('ashby').optional(),
    lever: createWorkerSourceEntrySchema('lever').optional(),
  })
  .refine(
    (sources) =>
      sources.jobicy?.enabled === true ||
      sources.himalayas?.enabled === true ||
      sources.greenhouse?.enabled === true ||
      sources.ashby?.enabled === true ||
      sources.lever?.enabled === true,
    {
      path: ['sources'],
      error: 'At least one worker source must be enabled',
    },
  );

export const workerPrefilterSchema = z.strictObject({
  titleIncludeKeywords: z.array(nonblankText(64)).max(128).optional(),
  titleExcludeKeywords: z.array(nonblankText(64)).max(300).optional(),
  locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  seniorityExcludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  departmentIncludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  departmentExcludeKeywords: z.array(nonblankText(64)).max(32).optional(),
});

export type WorkerPrefilter = z.infer<typeof workerPrefilterSchema>;

export const workerJobConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  datasetId: z.uuid(),
  scopeId: workerConfigDocIdSchema,
  profile: candidateProfileSchema,
  sources: workerSourcesSchema,
  prefilter: workerPrefilterSchema.optional(),
});

export type WorkerJobConfig = z.infer<typeof workerJobConfigSchema>;

export const WORKER_RUN_STATUSES = [
  'completed',
  'partial',
  'locked',
  'interrupted',
  'failed',
] as const;

export const workerRunStatusSchema = z.enum(WORKER_RUN_STATUSES);
export type WorkerRunStatus = z.infer<typeof workerRunStatusSchema>;

export const workerRunSummarySchema = z.strictObject({
  runId: z.uuid(),
  datasetId: z.uuid(),
  scopeId: workerConfigDocIdSchema,
  startedAt: instantSchema,
  endedAt: instantSchema,
  status: workerRunStatusSchema,
  sources: z.array(sourceKeySchema).readonly(),
  fetchedCount: z.int().min(0),
  deduplicatedCount: z.int().min(0),
  prefilteredCount: z.int().min(0).default(0),
  rankedCount: z.int().min(0),
  reusedCount: z.int().min(0),
  unrankedCount: z.int().min(0),
  verdictCounts: z.strictObject({
    apply: z.int().min(0),
    maybe: z.int().min(0),
    skip: z.int().min(0),
  }),
  interrupted: z.boolean(),
  errorCode: z.string().min(1).max(120).nullable(),
});

export type WorkerRunSummary = z.infer<typeof workerRunSummarySchema>;

export interface WorkerJobEnv {
  readonly geminiApiKey: string | null;
  readonly configDocId: string;
  readonly deadlineMs: number;
}

function parseWorkerDeadlineMs(
  rawValue: string | undefined,
  issues: string[],
): number {
  if (rawValue === undefined) {
    return screeningLimits.commandMs;
  }
  const trimmed = rawValue.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    issues.push(
      `JOBSCOUT_WORKER_DEADLINE_MS must be an integer between ${String(WORKER_DEADLINE_MIN_MS)} and ${String(WORKER_DEADLINE_MAX_MS)}.`,
    );
    return screeningLimits.commandMs;
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < WORKER_DEADLINE_MIN_MS ||
    parsed > WORKER_DEADLINE_MAX_MS
  ) {
    issues.push(
      `JOBSCOUT_WORKER_DEADLINE_MS must be between ${String(WORKER_DEADLINE_MIN_MS)} and ${String(WORKER_DEADLINE_MAX_MS)}.`,
    );
    return screeningLimits.commandMs;
  }
  return parsed;
}

function parseConfigDocId(
  rawValue: string | undefined,
  issues: string[],
): string {
  if (rawValue === undefined) {
    return DEFAULT_WORKER_CONFIG_DOC_ID;
  }
  const parsed = workerConfigDocIdSchema.safeParse(rawValue);
  if (!parsed.success) {
    issues.push(
      'JOBSCOUT_WORKER_CONFIG_DOC must be a single-segment lowercase slug (a-z, 0-9, _, -, 1-64 chars).',
    );
    return DEFAULT_WORKER_CONFIG_DOC_ID;
  }
  return parsed.data;
}

/**
 * Validates Cloud Run Job worker environment settings.
 * Fails closed on missing GEMINI_API_KEY in live_integration mode, invalid config doc IDs,
 * or out-of-range deadlines.
 */
export function loadWorkerJobEnv(
  env: Readonly<Record<string, string | undefined>>,
): WorkerJobEnv {
  const runtime = loadRuntimeConfig(env);
  const issues: string[] = [];

  const rawApiKey = env.GEMINI_API_KEY?.trim();
  let geminiApiKey: string | null = null;
  if (rawApiKey !== undefined && rawApiKey.length > 0) {
    geminiApiKey = rawApiKey;
  }
  if (runtime.providerMode === 'live_integration' && geminiApiKey === null) {
    issues.push(
      'GEMINI_API_KEY is required when JOBSCOUT_PROVIDER_MODE=live_integration.',
    );
  }

  const configDocId = parseConfigDocId(env.JOBSCOUT_WORKER_CONFIG_DOC, issues);
  const deadlineMs = parseWorkerDeadlineMs(
    env.JOBSCOUT_WORKER_DEADLINE_MS,
    issues,
  );

  if (issues.length > 0) {
    throw new RuntimeConfigError(issues);
  }

  return {
    geminiApiKey,
    configDocId,
    deadlineMs,
  };
}
