import { z } from 'zod';
import type { PageCursor, PageResult } from '../config.ts';

export const cursorSchema = z
  .string()
  .min(1)
  .max(4_096)
  .refine(
    (value) =>
      Buffer.byteLength(value) <= 4_096 &&
      !/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value) &&
      value.isWellFormed(),
  );

const jobsSchema = z.custom<unknown[]>(Array.isArray);
const countableEnvelope = z.object({
  jobs: jobsSchema,
  total_request_cost: z.unknown().optional(),
});
const envelopeSchema = countableEnvelope.extend({
  success: z.literal(true),
  statusCode: z.literal(200),
  apiVersion: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => /\S/u.test(value)),
  jobCount: z.int().nonnegative(),
  nextCursor: cursorSchema.nullable(),
  hasMore: z.boolean(),
  appliedFilters: z
    .object({
      count: z.literal(50).optional(),
      geo: z
        .string()
        .refine(
          (value) =>
            value.split(',').sort().join(',') === 'anywhere,europe,germany',
        )
        .optional(),
      industry: z.literal('engineering').optional(),
      cursor: cursorSchema.nullable().optional(),
      tag: z.literal(['', null]).optional(),
    })
    .optional(),
});

export interface JobicyPage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'opaque' }> | null;
}

type DecodedPage =
  { ok: true; page: JobicyPage } | Extract<PageResult, { ok: false }>;

export function decodeJobicyPage(
  bytes: Uint8Array,
  maxItems: number,
  cursor: string | null,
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

  // Inspect the array length before validating any element or deriving page evidence.
  const returnedCount = countable.data.jobs.length;
  if (returnedCount > maxItems) {
    return { ok: false, returnedCount, error: { kind: 'over_delivery' } };
  }
  // This documented billing marker is exclusive to authorized responses.
  if (countable.data.total_request_cost !== undefined) {
    return { ok: false, returnedCount, error: { kind: 'access_denied' } };
  }

  const decoded = envelopeSchema.safeParse(raw);
  if (!decoded.success) {
    return { ok: false, returnedCount, error: { kind: 'invalid_envelope' } };
  }
  const { jobCount, hasMore, nextCursor, appliedFilters, jobs } = decoded.data;
  if (
    jobCount !== returnedCount ||
    hasMore !== (nextCursor !== null) ||
    (appliedFilters?.cursor !== undefined && appliedFilters.cursor !== cursor)
  ) {
    return { ok: false, returnedCount, error: { kind: 'invalid_envelope' } };
  }

  const next =
    nextCursor === null ? null : { kind: 'opaque' as const, value: nextCursor };
  return { ok: true, page: { jobs, next } };
}
