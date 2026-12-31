import type { IngestedVacancy, WorkerPrefilter } from '@job-scout/core';

export interface PrefilterResult<T> {
  readonly items: readonly T[];
  readonly prefilteredCount: number;
}

const NON_TOKEN_RUN = /[^\p{L}\p{N}]+/gu;

function normalizeForTokenMatch(value: string): string {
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

function collectSearchableLocation(vacancy: IngestedVacancy): string {
  const parts: string[] = [];
  const { locationText, workLocation } = vacancy.content;
  if (locationText !== null && locationText.trim().length > 0) {
    parts.push(locationText);
  }
  if (workLocation.kind === 'countries' && workLocation.values.length > 0) {
    parts.push(workLocation.values.join(' '));
  }
  return parts.join(' ');
}

function shouldKeepCandidate(
  vacancy: IngestedVacancy,
  titleIncludes: readonly string[],
  titleExcludes: readonly string[],
  locationIncludes: readonly string[],
): boolean {
  if (titleIncludes.length > 0 || titleExcludes.length > 0) {
    const normalizedTitle = normalizeForTokenMatch(vacancy.content.title);
    if (
      titleExcludes.length > 0 &&
      hasTokenMatch(normalizedTitle, titleExcludes)
    ) {
      return false;
    }
    if (
      titleIncludes.length > 0 &&
      !hasTokenMatch(normalizedTitle, titleIncludes)
    ) {
      return false;
    }
  }

  if (locationIncludes.length > 0) {
    if (vacancy.content.workLocation.kind === 'worldwide') {
      return true;
    }
    const normalizedLocation = normalizeForTokenMatch(
      collectSearchableLocation(vacancy),
    );
    // Preserve vacancies with unknown or blank location (fail-open).
    if (normalizedLocation.length === 0) {
      return true;
    }
    return hasTokenMatch(normalizedLocation, locationIncludes);
  }

  return true;
}

/**
 * Filters deduplicated candidates across all sources before AI ranking using
 * token-boundary-safe normalized matching and fail-open unknown locations.
 */
export function prefilterCandidates<
  T extends { readonly vacancy: IngestedVacancy },
>(
  items: readonly T[],
  prefilter: WorkerPrefilter | undefined,
): PrefilterResult<T> {
  if (prefilter === undefined) {
    return { items, prefilteredCount: 0 };
  }

  const titleIncludes = normalizeKeywords(prefilter.titleIncludeKeywords);
  const titleExcludes = normalizeKeywords(prefilter.titleExcludeKeywords);
  const locationIncludes = normalizeKeywords(prefilter.locationIncludeKeywords);

  if (
    titleIncludes.length === 0 &&
    titleExcludes.length === 0 &&
    locationIncludes.length === 0
  ) {
    return { items, prefilteredCount: 0 };
  }

  const kept: T[] = [];
  let prefilteredCount = 0;

  for (const item of items) {
    if (
      shouldKeepCandidate(
        item.vacancy,
        titleIncludes,
        titleExcludes,
        locationIncludes,
      )
    ) {
      kept.push(item);
    } else {
      prefilteredCount += 1;
    }
  }

  return { items: kept, prefilteredCount };
}
