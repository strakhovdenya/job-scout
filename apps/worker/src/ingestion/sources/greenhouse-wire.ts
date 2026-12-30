import { z } from 'zod';
import type { PageCursor, PageResult } from '../config.ts';
import {
  compileGreenhouseIndexFilters,
  matchesGreenhouseIndexFilter,
  type GreenhouseIndexFilters,
} from './greenhouse-filter.ts';

const jobsSchema = z.custom<unknown[]>(Array.isArray);
const envelopeSchema = z.object({
  jobs: jobsSchema,
});

export interface GreenhousePage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: GreenhousePage } | Extract<PageResult, { ok: false }>;

type DecodedJobDetail =
  { ok: true; job: Record<string, unknown> } | { ok: false };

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

export function decodeGreenhouseIndexPage(
  bytes: Uint8Array,
  remainingItems: number,
  currentPage: number,
  totalBoards: number,
  filters: GreenhouseIndexFilters = {},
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

  const compiledFilters = compileGreenhouseIndexFilters(filters);
  const kept = decoded.data.jobs.filter((job) =>
    matchesGreenhouseIndexFilter(job, compiledFilters),
  );
  const jobs = kept.slice(0, Math.max(0, remainingItems));
  const next =
    currentPage < totalBoards && remainingItems > kept.length
      ? { kind: 'page' as const, value: currentPage + 1 }
      : null;

  return { ok: true, page: { jobs, next } };
}

export function decodeGreenhouseJobDetail(bytes: Uint8Array): DecodedJobDetail {
  const parsed = parseUtf8Json(bytes);
  if (
    !parsed.ok ||
    typeof parsed.value !== 'object' ||
    parsed.value === null ||
    Array.isArray(parsed.value)
  ) {
    return { ok: false };
  }
  return { ok: true, job: parsed.value as Record<string, unknown> };
}
