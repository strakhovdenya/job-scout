import { z } from 'zod';
import type { PageCursor, PageResult } from '../config.ts';

const jobsSchema = z.custom<unknown[]>(Array.isArray);
const countableEnvelope = z.object({
  jobs: jobsSchema,
});

const envelopeSchema = countableEnvelope.extend({
  totalCount: z.int().nonnegative().optional(),
  offset: z.int().nonnegative().optional(),
  limit: z.int().positive().optional(),
  updatedAt: z.unknown().optional(),
});

export interface HimalayasPage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: HimalayasPage } | Extract<PageResult, { ok: false }>;

export function decodeHimalayasPage(
  bytes: Uint8Array,
  maxItems: number,
  currentPage: number,
): DecodedPage {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const countable = countableEnvelope.safeParse(raw);
  if (!countable.success) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const returnedCount = countable.data.jobs.length;
  if (returnedCount > maxItems) {
    return { ok: false, returnedCount, error: { kind: 'over_delivery' } };
  }

  const decoded = envelopeSchema.safeParse(raw);
  if (!decoded.success) {
    return { ok: false, returnedCount, error: { kind: 'invalid_envelope' } };
  }

  const { jobs, totalCount, offset, limit } = decoded.data;
  let hasMore = false;
  if (totalCount !== undefined && offset !== undefined && limit !== undefined) {
    hasMore = returnedCount > 0 && offset + returnedCount < totalCount;
  } else if (limit !== undefined) {
    hasMore = returnedCount >= limit;
  } else {
    hasMore = returnedCount >= 20;
  }

  const next = hasMore
    ? { kind: 'page' as const, value: currentPage + 1 }
    : null;
  return { ok: true, page: { jobs, next } };
}
