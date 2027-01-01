import type { PageCursor, PageResult } from '../../config.ts';
import {
  compileLeverFilters,
  matchesLeverFilter,
  type LeverFilters,
} from './lever-filter.ts';

export interface LeverPage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: LeverPage } | Extract<PageResult, { ok: false }>;

function parseUtf8Json(
  bytes: Uint8Array,
): { ok: true; value: unknown } | { ok: false } {
  try {
    return {
      ok: true,
      value: JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ),
    };
  } catch {
    return { ok: false };
  }
}

export function decodeLeverPage(
  bytes: Uint8Array,
  remainingItems: number,
  currentPage: number,
  totalBoards: number,
  filters: LeverFilters = {},
): DecodedPage {
  const parsed = parseUtf8Json(bytes);
  if (!parsed.ok || !Array.isArray(parsed.value)) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const compiledFilters = compileLeverFilters(filters);
  const kept = parsed.value.filter((job) =>
    matchesLeverFilter(job, compiledFilters),
  );
  const jobs = kept.slice(0, Math.max(0, remainingItems));
  const next =
    currentPage < totalBoards && remainingItems > kept.length
      ? { kind: 'page' as const, value: currentPage + 1 }
      : null;

  return { ok: true, page: { jobs, next } };
}
