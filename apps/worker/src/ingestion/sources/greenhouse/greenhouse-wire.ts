import { z } from 'zod';
import type { PageCursor, PageResult } from '../../config.ts';
import {
  compileGreenhouseIndexFilters,
  matchesGreenhouseIndexFilter,
  normalizeForTokenMatch,
  type GreenhouseIndexFilters,
} from './greenhouse-filter.ts';

const positiveJobIdSchema = z.int().positive();
const jobsSchema = z.custom<unknown[]>(Array.isArray);
const departmentSchema = z.object({
  id: z.number().nullable().optional(),
  name: z.string().optional(),
  jobs: jobsSchema,
});
const envelopeSchema = z.object({
  departments: z.custom<unknown[]>(Array.isArray),
});

export interface GreenhousePage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: GreenhousePage } | Extract<PageResult, { ok: false }>;

type DecodedJobDetail =
  { ok: true; job: Record<string, unknown> } | { ok: false };

function parseUtf8Json(
  bytes: Uint8Array,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return {
      ok: true,
      value: JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ),
    };
  } catch {
    return { ok: false };
  }
}

function resolveRealDepartmentName(
  id: number | null | undefined,
  rawName: string | undefined,
): string | null {
  if (id === null || rawName === undefined) {
    return null;
  }
  const trimmed = rawName.trim();
  const normalized = normalizeForTokenMatch(trimmed);
  if (normalized.length === 0 || normalized === 'no department') {
    return null;
  }
  return trimmed;
}

function extractNumericJobId(job: unknown): number | null {
  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return null;
  }
  const parsed = positiveJobIdSchema.safeParse(
    (job as Record<string, unknown>).id,
  );
  return parsed.success ? parsed.data : null;
}

function flattenDepartmentJobs(
  departments: readonly unknown[],
): { ok: true; jobs: unknown[] } | { ok: false } {
  const flattened: unknown[] = [];
  const mergedByJobId = new Map<
    number,
    {
      job: Record<string, unknown>;
      departmentKeys: Set<string>;
      departments: { name: string }[];
    }
  >();

  for (const rawDepartment of departments) {
    const parsedDepartment = departmentSchema.safeParse(rawDepartment);
    if (!parsedDepartment.success) {
      return { ok: false };
    }

    const realName = resolveRealDepartmentName(
      parsedDepartment.data.id,
      parsedDepartment.data.name,
    );
    const departmentKey =
      realName === null ? null : normalizeForTokenMatch(realName);

    for (const rawJob of parsedDepartment.data.jobs) {
      const jobId = extractNumericJobId(rawJob);
      if (jobId === null) {
        flattened.push(rawJob);
        continue;
      }

      const existing = mergedByJobId.get(jobId);
      if (existing !== undefined) {
        if (
          realName !== null &&
          departmentKey !== null &&
          !existing.departmentKeys.has(departmentKey)
        ) {
          existing.departmentKeys.add(departmentKey);
          existing.departments.push({ name: realName });
        }
        continue;
      }

      const departmentEntries: { name: string }[] = [];
      const departmentKeys = new Set<string>();
      if (realName !== null && departmentKey !== null) {
        departmentKeys.add(departmentKey);
        departmentEntries.push({ name: realName });
      }
      const mergedJob: Record<string, unknown> = {
        ...(rawJob as Record<string, unknown>),
        departments: departmentEntries,
      };
      mergedByJobId.set(jobId, {
        job: mergedJob,
        departmentKeys,
        departments: departmentEntries,
      });
      flattened.push(mergedJob);
    }
  }

  return { ok: true, jobs: flattened };
}

export function decodeGreenhouseIndexPage(
  bytes: Uint8Array,
  remainingItems: number,
  currentPage: number,
  totalBoards: number,
  filters: GreenhouseIndexFilters = {},
): DecodedPage {
  const parsed = parseUtf8Json(bytes);
  if (!parsed.ok) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const decoded = envelopeSchema.safeParse(parsed.value);
  if (!decoded.success) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const flattened = flattenDepartmentJobs(decoded.data.departments);
  if (!flattened.ok) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const compiledFilters = compileGreenhouseIndexFilters(filters);
  const kept = flattened.jobs.filter((job) =>
    matchesGreenhouseIndexFilter(job, compiledFilters),
  );
  const jobs = kept.slice(0, Math.max(0, remainingItems));
  const next =
    currentPage < totalBoards && remainingItems > kept.length
      ? { kind: 'page' as const, value: currentPage + 1 }
      : null;

  return { ok: true, page: { jobs, next } };
}

export function decodeGreenhouseJobDetail(bytes: Uint8Array): DecodedJobDetail {
  const parsed = parseUtf8Json(bytes);
  if (
    !parsed.ok ||
    typeof parsed.value !== 'object' ||
    parsed.value === null ||
    Array.isArray(parsed.value)
  ) {
    return { ok: false };
  }
  return { ok: true, job: parsed.value as Record<string, unknown> };
}
