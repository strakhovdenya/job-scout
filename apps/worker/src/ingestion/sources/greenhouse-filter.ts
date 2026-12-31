import { z } from 'zod';

const NON_TOKEN_RUN = /[^\p{L}\p{N}]+/gu;

const departmentEntrySchema = z.object({
  name: z.string(),
});

const locationSchema = z.object({
  name: z.string().nullable().optional(),
});

export interface GreenhouseIndexFilters {
  readonly departmentIncludeKeywords?: readonly string[] | undefined;
  readonly departmentExcludeKeywords?: readonly string[] | undefined;
  readonly locationIncludeKeywords?: readonly string[] | undefined;
  readonly titleIncludeKeywords?: readonly string[] | undefined;
  readonly titleExcludeKeywords?: readonly string[] | undefined;
}

export interface CompiledGreenhouseIndexFilters {
  readonly departmentInclude: readonly string[];
  readonly departmentExclude: readonly string[];
  readonly locationInclude: readonly string[];
  readonly titleInclude: readonly string[];
  readonly titleExclude: readonly string[];
}

export function normalizeForTokenMatch(value: string): string {
  return value.toLowerCase().replace(NON_TOKEN_RUN, ' ').trim();
}

function normalizeKeywords(
  keywords: readonly string[] | undefined,
): readonly string[] {
  if (keywords === undefined || keywords.length === 0) {
    return [];
  }
  const normalized: string[] = [];
  for (const keyword of keywords) {
    const token = normalizeForTokenMatch(keyword);
    if (token.length > 0) {
      normalized.push(token);
    }
  }
  return normalized;
}

function hasTokenMatch(
  normalizedText: string,
  normalizedKeywords: readonly string[],
): boolean {
  if (normalizedText.length === 0) {
    return false;
  }
  const padded = ` ${normalizedText} `;
  for (const keyword of normalizedKeywords) {
    if (padded.includes(` ${keyword} `)) {
      return true;
    }
  }
  return false;
}

function extractDepartmentNames(job: Record<string, unknown>): string[] {
  const { departments } = job;
  if (!Array.isArray(departments) || departments.length === 0) {
    return [];
  }
  const names: string[] = [];
  for (const entry of departments) {
    const parsed = departmentEntrySchema.safeParse(entry);
    if (!parsed.success) {
      continue;
    }
    const normalized = normalizeForTokenMatch(parsed.data.name);
    if (normalized.length > 0) {
      names.push(normalized);
    }
  }
  return names;
}

function extractLocationName(job: Record<string, unknown>): string {
  const parsed = locationSchema.safeParse(job.location);
  if (!parsed.success || typeof parsed.data.name !== 'string') {
    return '';
  }
  return normalizeForTokenMatch(parsed.data.name);
}

export function compileGreenhouseIndexFilters(
  filters: GreenhouseIndexFilters,
): CompiledGreenhouseIndexFilters {
  return {
    departmentInclude: normalizeKeywords(filters.departmentIncludeKeywords),
    departmentExclude: normalizeKeywords(filters.departmentExcludeKeywords),
    locationInclude: normalizeKeywords(filters.locationIncludeKeywords),
    titleInclude: normalizeKeywords(filters.titleIncludeKeywords),
    titleExclude: normalizeKeywords(filters.titleExcludeKeywords),
  };
}

/**
 * Evaluates a lightweight Greenhouse index entry before fetching its detail payload.
 * Uses token-boundary-safe normalized matching and fail-open behavior for missing
 * departments or location values.
 */
export function matchesGreenhouseIndexFilter(
  job: unknown,
  compiled: CompiledGreenhouseIndexFilters,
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
    const departmentNames = extractDepartmentNames(record);
    if (departmentNames.length > 0) {
      if (
        compiled.departmentInclude.length > 0 &&
        !departmentNames.some((name) =>
          hasTokenMatch(name, compiled.departmentInclude),
        )
      ) {
        return false;
      }
      if (
        compiled.departmentExclude.length > 0 &&
        departmentNames.some((name) =>
          hasTokenMatch(name, compiled.departmentExclude),
        )
      ) {
        return false;
      }
    }
  }

  if (compiled.locationInclude.length > 0) {
    const normalizedLocation = extractLocationName(record);
    // Preserve jobs with missing or blank location (fail-open).
    if (
      normalizedLocation.length > 0 &&
      !hasTokenMatch(normalizedLocation, compiled.locationInclude)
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
