import { z } from 'zod';
import type { PageCursor, PageResult } from '../config.ts';

const jobsSchema = z.custom<unknown[]>(Array.isArray);
const envelopeSchema = z.object({
  jobs: jobsSchema,
});
const departmentSchema = z.object({
  name: z.string(),
});

export interface GreenhousePage {
  jobs: readonly unknown[];
  next: Extract<PageCursor, { kind: 'page' }> | null;
}

type DecodedPage =
  { ok: true; page: GreenhousePage } | Extract<PageResult, { ok: false }>;

function matchesDepartmentFilter(
  job: unknown,
  normalizedKeywords: readonly string[],
): boolean {
  if (normalizedKeywords.length === 0) {
    return true;
  }
  if (typeof job !== 'object' || job === null || !('departments' in job)) {
    return true;
  }
  const { departments } = job;
  if (!Array.isArray(departments) || departments.length === 0) {
    return true;
  }
  return departments.some((entry: unknown) => {
    const parsed = departmentSchema.safeParse(entry);
    if (!parsed.success) {
      return false;
    }
    const lowerName = parsed.data.name.toLowerCase();
    return normalizedKeywords.some((keyword) => lowerName.includes(keyword));
  });
}

export function decodeGreenhousePage(
  bytes: Uint8Array,
  remainingItems: number,
  currentPage: number,
  totalBoards: number,
  departmentIncludeKeywords?: readonly string[],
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

  const decoded = envelopeSchema.safeParse(raw);
  if (!decoded.success) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    };
  }

  const normalizedKeywords = (departmentIncludeKeywords ?? [])
    .map((keyword) => keyword.trim().toLowerCase())
    .filter((keyword) => keyword.length > 0);
  const kept = decoded.data.jobs.filter((job) =>
    matchesDepartmentFilter(job, normalizedKeywords),
  );
  const jobs = kept.slice(0, Math.max(0, remainingItems));
  const next =
    currentPage < totalBoards && remainingItems > kept.length
      ? { kind: 'page' as const, value: currentPage + 1 }
      : null;

  return { ok: true, page: { jobs, next } };
}
