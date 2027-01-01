import { z } from 'zod';
import {
  compileCandidateFilter,
  isCandidateFilterEmpty,
  matchesCandidateFilter,
  type CandidateFilterRules,
  type CompiledCandidateFilter,
} from '../candidate-filter.ts';

const secondaryLocationSchema = z.object({
  location: z.string().nullable().optional(),
});

export type AshbyFilters = Pick<
  CandidateFilterRules,
  | 'departmentIncludeKeywords'
  | 'departmentExcludeKeywords'
  | 'locationIncludeKeywords'
  | 'titleIncludeKeywords'
  | 'titleExcludeKeywords'
>;

export type CompiledAshbyFilters = CompiledCandidateFilter;

function extractDepartmentValues(job: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const field of [job.department, job.team]) {
    if (typeof field === 'string') {
      values.push(field);
    }
  }
  return values;
}

function extractLocationValues(job: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (typeof job.location === 'string') {
    values.push(job.location);
  }
  if (Array.isArray(job.secondaryLocations)) {
    for (const entry of job.secondaryLocations) {
      const parsed = secondaryLocationSchema.safeParse(entry);
      if (parsed.success && typeof parsed.data.location === 'string') {
        values.push(parsed.data.location);
      }
    }
  }
  return values;
}

export function compileAshbyFilters(
  filters: AshbyFilters,
): CompiledAshbyFilters {
  return compileCandidateFilter(filters);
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
      departments: extractDepartmentValues(record),
      locations: extractLocationValues(record),
    },
    compiled,
  );
}
