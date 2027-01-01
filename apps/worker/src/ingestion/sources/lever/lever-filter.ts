import {
  compileCandidateFilter,
  isCandidateFilterEmpty,
  matchesCandidateFilter,
  type CandidateFilterRules,
  type CompiledCandidateFilter,
} from '../candidate-filter.ts';

export type LeverFilters = Pick<
  CandidateFilterRules,
  | 'departmentIncludeKeywords'
  | 'departmentExcludeKeywords'
  | 'locationIncludeKeywords'
  | 'titleIncludeKeywords'
  | 'titleExcludeKeywords'
  | 'seniorityExcludeKeywords'
>;

export type CompiledLeverFilters = CompiledCandidateFilter;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pushString(target: string[], value: unknown): void {
  if (typeof value === 'string') {
    target.push(value);
  }
}

function extractDepartmentValues(
  categories: Record<string, unknown> | null,
): string[] {
  if (categories === null) {
    return [];
  }
  const values: string[] = [];
  pushString(values, categories.department);
  pushString(values, categories.team);
  return values;
}

function extractLocationValues(
  record: Record<string, unknown>,
  categories: Record<string, unknown> | null,
): string[] {
  const values: string[] = [];
  if (categories !== null) {
    pushString(values, categories.location);
    if (Array.isArray(categories.allLocations)) {
      for (const entry of categories.allLocations) {
        pushString(values, entry);
      }
    }
  }
  pushString(values, record.country);
  return values;
}

function extractSeniorityValues(
  categories: Record<string, unknown> | null,
): string[] {
  if (categories === null) {
    return [];
  }
  const values: string[] = [];
  pushString(values, categories.level);
  return values;
}

export function compileLeverFilters(
  filters: LeverFilters,
): CompiledLeverFilters {
  return compileCandidateFilter(filters);
}

/**
 * Evaluates a Lever job posting before normalization and persistence.
 * Uses token-boundary-safe normalized matching and fail-open behavior when
 * department/team, location, or seniority metadata is missing or blank.
 */
export function matchesLeverFilter(
  job: unknown,
  compiled: CompiledLeverFilters,
): boolean {
  if (isCandidateFilterEmpty(compiled)) {
    return true;
  }
  if (!isPlainObject(job)) {
    return true;
  }

  const categories = isPlainObject(job.categories) ? job.categories : null;
  return matchesCandidateFilter(
    {
      title: typeof job.text === 'string' ? job.text : undefined,
      departments: extractDepartmentValues(categories),
      locations: extractLocationValues(job, categories),
      seniorities: extractSeniorityValues(categories),
    },
    compiled,
  );
}
