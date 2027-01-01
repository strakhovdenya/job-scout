import { z } from 'zod';
import {
  compileCandidateFilter,
  isCandidateFilterEmpty,
  matchesCandidateFilter,
  type CandidateFilterRules,
  type CompiledCandidateFilter,
} from '../candidate-filter.ts';
import { normalizeForTokenMatch } from '../keyword-match.ts';

export { normalizeForTokenMatch };

const departmentEntrySchema = z.object({
  name: z.string(),
});

const locationSchema = z.object({
  name: z.string().nullable().optional(),
});

export type GreenhouseIndexFilters = Pick<
  CandidateFilterRules,
  | 'departmentIncludeKeywords'
  | 'departmentExcludeKeywords'
  | 'locationIncludeKeywords'
  | 'titleIncludeKeywords'
  | 'titleExcludeKeywords'
>;

export type CompiledGreenhouseIndexFilters = CompiledCandidateFilter;

function extractDepartmentNames(job: Record<string, unknown>): string[] {
  const { departments } = job;
  if (!Array.isArray(departments) || departments.length === 0) {
    return [];
  }
  const names: string[] = [];
  for (const entry of departments) {
    const parsed = departmentEntrySchema.safeParse(entry);
    if (parsed.success) {
      names.push(parsed.data.name);
    }
  }
  return names;
}

function extractLocationValues(job: Record<string, unknown>): string[] {
  const parsed = locationSchema.safeParse(job.location);
  if (!parsed.success || typeof parsed.data.name !== 'string') {
    return [];
  }
  return [parsed.data.name];
}

export function compileGreenhouseIndexFilters(
  filters: GreenhouseIndexFilters,
): CompiledGreenhouseIndexFilters {
  return compileCandidateFilter(filters);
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
  if (isCandidateFilterEmpty(compiled)) {
    return true;
  }

  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return true;
  }

  const record = job as Record<string, unknown>;
  return matchesCandidateFilter(
    {
      title: typeof record.title === 'string' ? record.title : undefined,
      departments: extractDepartmentNames(record),
      locations: extractLocationValues(record),
    },
    compiled,
  );
}
