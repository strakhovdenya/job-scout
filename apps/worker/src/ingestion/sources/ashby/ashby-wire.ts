import { z } from 'zod';
import type { PageCursor, PageResult } from '../../config.ts';
import {
  compileAshbyFilters,
  matchesAshbyFilter,
  type AshbyFilters,
} from './ashby-filter.ts';

const envelopeSchema = z.object({
  jobs: z.custom<unknown[]>(Array.isArray),
});

export interface AshbyPage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: AshbyPage } | Extract<PageResult, { ok: false }>;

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

function isUnlistedJob(job: unknown): boolean {
  return (
    typeof job === 'object' &&
    job !== null &&
    !Array.isArray(job) &&
    (job as Record<string, unknown>).isListed === false
  );
}

export function decodeAshbyPage(
  bytes: Uint8Array,
  remainingItems: number,
  currentPage: number,
  totalBoards: number,
  filters: AshbyFilters = {},
): DecodedPage {
  const parsed = parseUtf8Json(bytes);
  if (!parsed.ok) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const decoded = envelopeSchema.safeParse(parsed.value);
  if (!decoded.success) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const compiledFilters = compileAshbyFilters(filters);
  const kept = decoded.data.jobs.filter(
    (job) => !isUnlistedJob(job) && matchesAshbyFilter(job, compiledFilters),
  );
  const jobs = kept.slice(0, Math.max(0, remainingItems));
  const next =
    currentPage < totalBoards && remainingItems > kept.length
      ? { kind: 'page' as const, value: currentPage + 1 }
      : null;

  return { ok: true, page: { jobs, next } };
}
