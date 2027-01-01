import type { WorkerPrefilter } from '@job-scout/core';
import { z } from 'zod';
import type { PageCursor, PageResult } from '../../config.ts';
import {
  compileCandidateFilter,
  isCandidateFilterEmpty,
  matchesCandidateFilter,
  type CandidateFilterInput,
} from '../candidate-filter.ts';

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

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      result.push(item);
    }
  }
  return result;
}

function extractHimalayasFilterInput(
  job: unknown,
): CandidateFilterInput | null {
  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return null;
  }
  const record = job as Record<string, unknown>;
  const { locationRestrictions, seniority } = record;
  const isWorldwide =
    Array.isArray(locationRestrictions) && locationRestrictions.length === 0;
  const locations = isWorldwide ? [] : extractStringArray(locationRestrictions);
  let seniorities: string[] = [];
  if (Array.isArray(seniority)) {
    seniorities = extractStringArray(seniority);
  } else if (typeof seniority === 'string' && seniority.trim().length > 0) {
    seniorities = [seniority];
  }
  return {
    title: typeof record.title === 'string' ? record.title : undefined,
    locations,
    isWorldwide,
    seniorities,
  };
}

export function decodeHimalayasPage(
  bytes: Uint8Array,
  maxItems: number,
  currentPage: number,
  prefilter?: WorkerPrefilter,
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

  const compiled = compileCandidateFilter(prefilter);
  if (isCandidateFilterEmpty(compiled)) {
    return { ok: true, page: { jobs, next } };
  }

  const keptJobs = jobs.filter((job) => {
    const filterInput = extractHimalayasFilterInput(job);
    if (filterInput === null) {
      return true;
    }
    return matchesCandidateFilter(filterInput, compiled);
  });

  return { ok: true, page: { jobs: keptJobs, next } };
}
