import type {
  InboxRemoteFromGermany,
  InboxVacancyItem,
  InboxVerdict,
  VacancyDecision,
} from '@job-scout/core';

export type InboxVerdictFilter = 'all' | InboxVerdict;
export type InboxDecisionFilter = 'all' | VacancyDecision;
export type InboxRemoteFilter = 'all' | InboxRemoteFromGermany;
export type InboxSortOrder = 'recommended' | 'newest';

export interface InboxFilterState {
  readonly verdict: InboxVerdictFilter;
  readonly decision: InboxDecisionFilter;
  readonly remote: InboxRemoteFilter;
  readonly source: string;
  readonly searchQuery: string;
  readonly sort: InboxSortOrder;
}

export interface ParsedInboxUrlState {
  readonly decision?: InboxDecisionFilter | undefined;
  readonly verdict?: InboxVerdictFilter | undefined;
  readonly remote?: InboxRemoteFilter | undefined;
  readonly source?: string | undefined;
  readonly searchQuery?: string | undefined;
  readonly sort?: InboxSortOrder | undefined;
  readonly selectedRecordId?: string | undefined;
}

const VALID_VERDICTS = new Set<string>([
  'all',
  'worth_exploring',
  'maybe',
  'skip',
]);
const VALID_DECISIONS = new Set<string>(['all', 'new', 'saved', 'dismissed']);
const VALID_REMOTES = new Set<string>([
  'all',
  'allowed',
  'not_allowed',
  'unknown',
]);
const VALID_SORTS = new Set<string>(['recommended', 'newest']);

function firstParamValue(
  raw: string | readonly string[] | undefined,
): string | undefined {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string') {
    return raw[0];
  }
  return undefined;
}

function parseVerdictParam(
  value: string | undefined,
): InboxVerdictFilter | undefined {
  if (value !== undefined && VALID_VERDICTS.has(value)) {
    switch (value) {
      case 'all':
      case 'worth_exploring':
      case 'maybe':
      case 'skip':
        return value;
      default:
        return undefined;
    }
  }
  return undefined;
}

function parseDecisionParam(
  value: string | undefined,
): InboxDecisionFilter | undefined {
  if (value !== undefined && VALID_DECISIONS.has(value)) {
    switch (value) {
      case 'all':
      case 'new':
      case 'saved':
      case 'dismissed':
        return value;
      default:
        return undefined;
    }
  }
  return undefined;
}

function parseRemoteParam(
  value: string | undefined,
): InboxRemoteFilter | undefined {
  if (value !== undefined && VALID_REMOTES.has(value)) {
    switch (value) {
      case 'all':
      case 'allowed':
      case 'not_allowed':
      case 'unknown':
        return value;
      default:
        return undefined;
    }
  }
  return undefined;
}

function parseSortParam(value: string | undefined): InboxSortOrder | undefined {
  if (value !== undefined && VALID_SORTS.has(value)) {
    if (value === 'recommended' || value === 'newest') {
      return value;
    }
  }
  return undefined;
}

/** Validates and extracts inbox filter/selection parameters from URL search params. */
export function parseInboxSearchParams(
  params: Readonly<Record<string, string | readonly string[] | undefined>>,
): ParsedInboxUrlState {
  const sourceRaw = firstParamValue(params.source)?.trim();
  const queryRaw = firstParamValue(params.q);
  const selectedRaw = firstParamValue(params.selected)?.trim();

  return {
    decision: parseDecisionParam(firstParamValue(params.decision)),
    verdict: parseVerdictParam(firstParamValue(params.verdict)),
    remote: parseRemoteParam(firstParamValue(params.remote)),
    source:
      sourceRaw !== undefined && sourceRaw.length > 0 ? sourceRaw : undefined,
    searchQuery:
      queryRaw !== undefined && queryRaw.trim().length > 0
        ? queryRaw
        : undefined,
    sort: parseSortParam(firstParamValue(params.sort)),
    selectedRecordId:
      selectedRaw !== undefined && selectedRaw.length > 0
        ? selectedRaw
        : undefined,
  };
}

/** Serializes inbox filter and selection state into a query string (without leading "?"). */
export function buildInboxSearchParams(
  state: InboxFilterState,
  selectedRecordId: string | null,
): string {
  const params = new URLSearchParams();
  if (state.decision !== 'all') {
    params.set('decision', state.decision);
  }
  if (state.verdict !== 'all') {
    params.set('verdict', state.verdict);
  }
  if (state.remote !== 'all') {
    params.set('remote', state.remote);
  }
  if (state.source !== 'all') {
    params.set('source', state.source);
  }
  const trimmedQuery = state.searchQuery.trim();
  if (trimmedQuery.length > 0) {
    params.set('q', trimmedQuery);
  }
  if (state.sort !== 'recommended') {
    params.set('sort', state.sort);
  }
  if (selectedRecordId !== null && selectedRecordId.trim().length > 0) {
    params.set('selected', selectedRecordId);
  }
  return params.toString();
}

function matchesSearchQuery(
  item: InboxVacancyItem,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery.length === 0) {
    return true;
  }
  const fields: readonly (string | null)[] = [
    item.title,
    item.employerName,
    item.employerLocation,
    item.sourceName,
    item.statedLanguages,
    item.descriptionText,
  ];
  return fields.some(
    (field) => field?.toLowerCase().includes(normalizedQuery) === true,
  );
}

function itemTimestampMs(item: InboxVacancyItem): number {
  const parsed = Date.parse(item.publishedAt ?? item.observedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Collects sorted unique source names present in the inbox snapshot. */
export function collectInboxSources(
  items: readonly InboxVacancyItem[],
): readonly string[] {
  const seen = new Set<string>();
  for (const item of items) {
    if (item.sourceName.trim().length > 0) {
      seen.add(item.sourceName);
    }
  }
  return [...seen].sort((left, right) => left.localeCompare(right));
}

/** Applies verdict, decision, remote, source, text search, and sorting to inbox items. */
export function applyInboxFiltersAndSort(
  items: readonly InboxVacancyItem[],
  state: InboxFilterState,
): readonly InboxVacancyItem[] {
  const normalizedQuery = state.searchQuery.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (state.verdict !== 'all' && item.verdict !== state.verdict) {
      return false;
    }
    if (state.decision !== 'all' && item.decision !== state.decision) {
      return false;
    }
    if (state.remote !== 'all' && item.remoteFromGermany !== state.remote) {
      return false;
    }
    if (state.source !== 'all' && item.sourceName !== state.source) {
      return false;
    }
    return matchesSearchQuery(item, normalizedQuery);
  });

  if (state.sort === 'recommended') {
    return filtered;
  }

  return [...filtered].sort(
    (left, right) => itemTimestampMs(right) - itemTimestampMs(left),
  );
}

/**
 * Picks the next recordId to display after a decision changes on the currently
 * selected vacancy. When the item leaves the active decision tab (e.g. saving
 * or dismissing on the "New" tab), advances to the next item in the queue.
 */
export function resolveNextSelectionAfterDecision(
  filteredItems: readonly InboxVacancyItem[],
  decidedRecordId: string,
  nextDecision: VacancyDecision,
  decisionFilter: InboxDecisionFilter,
): string | null {
  if (decisionFilter === 'all' || nextDecision === decisionFilter) {
    return decidedRecordId;
  }
  const currentIndex = filteredItems.findIndex(
    (item) => item.recordId === decidedRecordId,
  );
  if (currentIndex === -1) {
    return filteredItems[0]?.recordId ?? null;
  }
  const nextItem = filteredItems[currentIndex + 1];
  if (nextItem !== undefined) {
    return nextItem.recordId;
  }
  const previousItem = filteredItems[currentIndex - 1];
  return previousItem?.recordId ?? null;
}
