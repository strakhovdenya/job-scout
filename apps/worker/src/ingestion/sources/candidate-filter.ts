import {
  findTokenMatch,
  normalizeForTokenMatch,
  normalizeKeywords,
} from './keyword-match.ts';

export interface CandidateFilterRules {
  readonly departmentIncludeKeywords?: readonly string[] | undefined;
  readonly departmentExcludeKeywords?: readonly string[] | undefined;
  readonly locationIncludeKeywords?: readonly string[] | undefined;
  readonly titleIncludeKeywords?: readonly string[] | undefined;
  readonly titleExcludeKeywords?: readonly string[] | undefined;
  readonly seniorityExcludeKeywords?: readonly string[] | undefined;
}

export interface CompiledCandidateFilter {
  readonly departmentInclude: readonly string[];
  readonly departmentExclude: readonly string[];
  readonly locationInclude: readonly string[];
  readonly titleInclude: readonly string[];
  readonly titleExclude: readonly string[];
  readonly seniorityExclude: readonly string[];
}

export interface CandidateFilterInput {
  readonly title?: string | null | undefined;
  readonly departments?: readonly string[] | undefined;
  readonly locations?: readonly string[] | undefined;
  readonly isWorldwide?: boolean | undefined;
  readonly seniorities?: readonly string[] | undefined;
}

export type CandidateFilterDropReason =
  | 'department_include'
  | 'department_exclude'
  | 'location_include'
  | 'seniority_exclude'
  | 'title_exclude'
  | 'title_include';

export type CandidateFilterDiagnosis =
  | {
      readonly matched: true;
      readonly matchedIncludeKeyword: string | null;
    }
  | {
      readonly matched: false;
      readonly reason: CandidateFilterDropReason;
      readonly matchedKeyword: string | null;
    };

function findFirstMatchAcrossValues(
  normalizedValues: readonly string[],
  normalizedKeywords: readonly string[],
): string | null {
  for (const value of normalizedValues) {
    const matched = findTokenMatch(value, normalizedKeywords);
    if (matched !== null) {
      return matched;
    }
  }
  return null;
}

export function compileCandidateFilter(
  rules: CandidateFilterRules | undefined,
): CompiledCandidateFilter {
  if (rules === undefined) {
    return {
      departmentInclude: [],
      departmentExclude: [],
      locationInclude: [],
      titleInclude: [],
      titleExclude: [],
      seniorityExclude: [],
    };
  }
  return {
    departmentInclude: normalizeKeywords(rules.departmentIncludeKeywords),
    departmentExclude: normalizeKeywords(rules.departmentExcludeKeywords),
    locationInclude: normalizeKeywords(rules.locationIncludeKeywords),
    titleInclude: normalizeKeywords(rules.titleIncludeKeywords),
    titleExclude: normalizeKeywords(rules.titleExcludeKeywords),
    seniorityExclude: normalizeKeywords(rules.seniorityExcludeKeywords),
  };
}

export function isCandidateFilterEmpty(
  compiled: CompiledCandidateFilter,
): boolean {
  return (
    compiled.departmentInclude.length === 0 &&
    compiled.departmentExclude.length === 0 &&
    compiled.locationInclude.length === 0 &&
    compiled.titleInclude.length === 0 &&
    compiled.titleExclude.length === 0 &&
    compiled.seniorityExclude.length === 0
  );
}

/**
 * Evaluates a candidate against compiled cross-source filter rules using
 * token-boundary-safe normalized matching and fail-open semantics when
 * department, location, or seniority metadata is absent or blank.
 */
export function diagnoseCandidateFilter(
  input: CandidateFilterInput,
  compiled: CompiledCandidateFilter,
): CandidateFilterDiagnosis {
  if (isCandidateFilterEmpty(compiled)) {
    return { matched: true, matchedIncludeKeyword: null };
  }

  if (
    compiled.departmentInclude.length > 0 ||
    compiled.departmentExclude.length > 0
  ) {
    const departments = normalizeKeywords(input.departments);
    if (departments.length > 0) {
      if (
        compiled.departmentInclude.length > 0 &&
        findFirstMatchAcrossValues(departments, compiled.departmentInclude) ===
          null
      ) {
        return {
          matched: false,
          reason: 'department_include',
          matchedKeyword: null,
        };
      }
      if (compiled.departmentExclude.length > 0) {
        const excluded = findFirstMatchAcrossValues(
          departments,
          compiled.departmentExclude,
        );
        if (excluded !== null) {
          return {
            matched: false,
            reason: 'department_exclude',
            matchedKeyword: excluded,
          };
        }
      }
    }
  }

  if (compiled.locationInclude.length > 0 && input.isWorldwide !== true) {
    const locations = normalizeKeywords(input.locations);
    if (
      locations.length > 0 &&
      findFirstMatchAcrossValues(locations, compiled.locationInclude) === null
    ) {
      return {
        matched: false,
        reason: 'location_include',
        matchedKeyword: null,
      };
    }
  }

  if (compiled.seniorityExclude.length > 0) {
    const seniorities = normalizeKeywords(input.seniorities);
    if (seniorities.length > 0) {
      const excluded = findFirstMatchAcrossValues(
        seniorities,
        compiled.seniorityExclude,
      );
      if (excluded !== null) {
        return {
          matched: false,
          reason: 'seniority_exclude',
          matchedKeyword: excluded,
        };
      }
    }
  }

  if (
    (compiled.titleInclude.length > 0 || compiled.titleExclude.length > 0) &&
    typeof input.title === 'string'
  ) {
    const normalizedTitle = normalizeForTokenMatch(input.title);
    if (compiled.titleExclude.length > 0) {
      const excluded = findTokenMatch(normalizedTitle, compiled.titleExclude);
      if (excluded !== null) {
        return {
          matched: false,
          reason: 'title_exclude',
          matchedKeyword: excluded,
        };
      }
    }
    if (compiled.titleInclude.length > 0) {
      const included = findTokenMatch(normalizedTitle, compiled.titleInclude);
      if (included === null) {
        return {
          matched: false,
          reason: 'title_include',
          matchedKeyword: null,
        };
      }
      return { matched: true, matchedIncludeKeyword: included };
    }
  }

  return { matched: true, matchedIncludeKeyword: null };
}

export function matchesCandidateFilter(
  input: CandidateFilterInput,
  compiled: CompiledCandidateFilter,
): boolean {
  return diagnoseCandidateFilter(input, compiled).matched;
}
