import { z } from 'zod';
import {
  hasTokenMatch,
  normalizeForTokenMatch,
  normalizeKeywords,
} from './keyword-match.ts';

const secondaryLocationSchema = z.object({
  location: z.string().nullable().optional(),
});

export interface AshbyFilters {
  readonly departmentIncludeKeywords?: readonly string[] | undefined;
  readonly departmentExcludeKeywords?: readonly string[] | undefined;
  readonly locationIncludeKeywords?: readonly string[] | undefined;
  readonly titleIncludeKeywords?: readonly string[] | undefined;
  readonly titleExcludeKeywords?: readonly string[] | undefined;
}

export interface CompiledAshbyFilters {
  readonly departmentInclude: readonly string[];
  readonly departmentExclude: readonly string[];
  readonly locationInclude: readonly string[];
  readonly titleInclude: readonly string[];
  readonly titleExclude: readonly string[];
}

function extractDepartmentValues(job: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const field of [job.department, job.team]) {
    if (typeof field !== 'string') {
      continue;
    }
    const normalized = normalizeForTokenMatch(field);
    if (normalized.length > 0) {
      values.push(normalized);
    }
  }
  return values;
}

function extractLocationValues(job: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (typeof job.location === 'string') {
    const normalized = normalizeForTokenMatch(job.location);
    if (normalized.length > 0) {
      values.push(normalized);
    }
  }
  if (Array.isArray(job.secondaryLocations)) {
    for (const entry of job.secondaryLocations) {
      const parsed = secondaryLocationSchema.safeParse(entry);
      if (!parsed.success || typeof parsed.data.location !== 'string') {
        continue;
      }
      const normalized = normalizeForTokenMatch(parsed.data.location);
      if (normalized.length > 0) {
        values.push(normalized);
      }
    }
  }
  return values;
}

export function compileAshbyFilters(
  filters: AshbyFilters,
): CompiledAshbyFilters {
  return {
    departmentInclude: normalizeKeywords(filters.departmentIncludeKeywords),
    departmentExclude: normalizeKeywords(filters.departmentExcludeKeywords),
    locationInclude: normalizeKeywords(filters.locationIncludeKeywords),
    titleInclude: normalizeKeywords(filters.titleIncludeKeywords),
    titleExclude: normalizeKeywords(filters.titleExcludeKeywords),
  };
}

/**
 * Evaluates a listed Ashby job posting before normalization and persistence.
 * Uses token-boundary-safe normalized matching and fail-open behavior when
 * department/team or location values are missing or blank.
 */
export function matchesAshbyFilter(
  job: unknown,
  compiled: CompiledAshbyFilters,
): boolean {
  if (
    compiled.departmentInclude.length === 0 &&
    compiled.departmentExclude.length === 0 &&
    compiled.locationInclude.length === 0 &&
    compiled.titleInclude.length === 0 &&
    compiled.titleExclude.length === 0
  ) {
    return true;
  }

  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return true;
  }

  const record = job as Record<string, unknown>;

  if (
    compiled.departmentInclude.length > 0 ||
    compiled.departmentExclude.length > 0
  ) {
    const departments = extractDepartmentValues(record);
    if (departments.length > 0) {
      if (
        compiled.departmentInclude.length > 0 &&
        !departments.some((value) =>
          hasTokenMatch(value, compiled.departmentInclude),
        )
      ) {
        return false;
      }
      if (
        compiled.departmentExclude.length > 0 &&
        departments.some((value) =>
          hasTokenMatch(value, compiled.departmentExclude),
        )
      ) {
        return false;
      }
    }
  }

  if (compiled.locationInclude.length > 0) {
    const locations = extractLocationValues(record);
    // Preserve jobs with missing or blank location (fail-open).
    if (
      locations.length > 0 &&
      !locations.some((value) => hasTokenMatch(value, compiled.locationInclude))
    ) {
      return false;
    }
  }

  if (
    (compiled.titleInclude.length > 0 || compiled.titleExclude.length > 0) &&
    typeof record.title === 'string'
  ) {
    const normalizedTitle = normalizeForTokenMatch(record.title);
    if (
      compiled.titleExclude.length > 0 &&
      hasTokenMatch(normalizedTitle, compiled.titleExclude)
    ) {
      return false;
    }
    if (
      compiled.titleInclude.length > 0 &&
      !hasTokenMatch(normalizedTitle, compiled.titleInclude)
    ) {
      return false;
    }
  }

  return true;
}
