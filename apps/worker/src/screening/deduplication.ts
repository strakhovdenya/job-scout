import type { IngestedVacancy, SourceKey } from '@job-scout/core';

export interface DeduplicationResult<T> {
  readonly items: readonly T[];
  readonly removedCount: number;
  readonly alsoSeenOn: ReadonlyMap<string, readonly SourceKey[]>;
}

function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/u, '');
    return `${url.origin.toLowerCase()}${pathname.toLowerCase()}`;
  } catch {
    return null;
  }
}

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function locationScore(vacancy: IngestedVacancy): number {
  switch (vacancy.content.workLocation.kind) {
    case 'countries':
      return 3;
    case 'worldwide':
      return 2;
    case 'wording':
      return 1;
    default:
      return 0;
  }
}

const EMPLOYER_ATS_BONUS = 1_500_000;

function qualityScore(vacancy: IngestedVacancy): number {
  const descriptionLength = vacancy.content.description.text?.length ?? 0;
  const hasDescription =
    vacancy.content.description.coverage !== 'missing' && descriptionLength > 0;
  const atsBonus =
    hasDescription &&
    vacancy.content.application.destination?.kind === 'employer_ats'
      ? EMPLOYER_ATS_BONUS
      : 0;
  return locationScore(vacancy) * 1_000_000 + atsBonus + descriptionLength;
}

function candidateKeys(vacancy: IngestedVacancy): string[] {
  const keys: string[] = [];
  const url = normalizeUrl(
    vacancy.content.application.destination?.url ?? vacancy.origin.listingUrl,
  );
  if (url !== null) {
    keys.push(`url:${url}`);
  }
  const employer = normalizeText(vacancy.content.employerName);
  const title = normalizeText(vacancy.content.title);
  if (employer && title) {
    keys.push(`et:${employer}|${title}`);
  }
  return keys;
}

export function deduplicateByVacancy<
  T extends { readonly vacancy: IngestedVacancy },
>(
  items: readonly T[],
  options?: {
    readonly isPreferred?: (candidate: T, existing: T) => boolean;
  },
): DeduplicationResult<T> {
  const kept: T[] = [];
  const keyToIndex = new Map<string, number>();
  const alsoSeen = new Map<string, Set<SourceKey>>();
  let removedCount = 0;

  const prefer = (candidate: T, existing: T): boolean => {
    if (options?.isPreferred) {
      return options.isPreferred(candidate, existing);
    }
    return qualityScore(candidate.vacancy) > qualityScore(existing.vacancy);
  };

  for (const item of items) {
    const keys = candidateKeys(item.vacancy);
    let matchIndex: number | undefined;
    for (const key of keys) {
      const idx = keyToIndex.get(key);
      if (idx !== undefined) {
        matchIndex = idx;
        break;
      }
    }

    if (matchIndex === undefined) {
      const idx = kept.length;
      kept.push(item);
      for (const key of keys) {
        keyToIndex.set(key, idx);
      }
      continue;
    }

    const existing = kept[matchIndex];
    if (!existing) {
      continue;
    }
    // Only deduplicate across different sources here; same-source identity is
    // already handled by recordId.
    if (existing.vacancy.identity.source === item.vacancy.identity.source) {
      const idx = kept.length;
      kept.push(item);
      for (const key of keys) {
        if (!keyToIndex.has(key)) {
          keyToIndex.set(key, idx);
        }
      }
      continue;
    }

    removedCount += 1;
    const winner = prefer(item, existing) ? item : existing;
    const loser = winner === item ? existing : item;
    kept[matchIndex] = winner;

    const winnerId = winner.vacancy.identity.recordId;
    const loserId = loser.vacancy.identity.recordId;
    const mergedSources = new Set<SourceKey>([
      ...(alsoSeen.get(winnerId) ?? []),
      ...(alsoSeen.get(loserId) ?? []),
      loser.vacancy.identity.source,
    ]);
    mergedSources.delete(winner.vacancy.identity.source);
    alsoSeen.set(winnerId, mergedSources);
    alsoSeen.delete(loserId);

    for (const key of keys) {
      keyToIndex.set(key, matchIndex);
    }
  }

  const alsoSeenOn = new Map<string, readonly SourceKey[]>();
  for (const [recordId, sources] of alsoSeen.entries()) {
    if (sources.size > 0) {
      alsoSeenOn.set(recordId, [...sources].sort());
    }
  }

  return { items: kept, removedCount, alsoSeenOn };
}
