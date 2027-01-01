import type { IngestedVacancy, WorkerPrefilter } from '@job-scout/core';
import {
  compileCandidateFilter,
  isCandidateFilterEmpty,
  matchesCandidateFilter,
} from '../ingestion/sources/candidate-filter.ts';

export interface PrefilterResult<T> {
  readonly items: readonly T[];
  readonly prefilteredCount: number;
}

function collectLocationValues(vacancy: IngestedVacancy): readonly string[] {
  const values: string[] = [];
  const { locationText, workLocation } = vacancy.content;
  if (locationText !== null && locationText.trim().length > 0) {
    values.push(locationText);
  }
  if (workLocation.kind === 'countries' && workLocation.values.length > 0) {
    values.push(...workLocation.values);
  }
  return values;
}

/**
 * Filters deduplicated candidates across all sources before AI ranking using
 * the centralized candidate filter with fail-open semantics for missing metadata.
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

  const compiled = compileCandidateFilter(prefilter);
  if (isCandidateFilterEmpty(compiled)) {
    return { items, prefilteredCount: 0 };
  }

  const kept: T[] = [];
  let prefilteredCount = 0;

  for (const item of items) {
    const { content } = item.vacancy;
    if (
      matchesCandidateFilter(
        {
          title: content.title,
          locations: collectLocationValues(item.vacancy),
          isWorldwide: content.workLocation.kind === 'worldwide',
          seniorities: content.seniority ?? [],
        },
        compiled,
      )
    ) {
      kept.push(item);
    } else {
      prefilteredCount += 1;
    }
  }

  return { items: kept, prefilteredCount };
}
