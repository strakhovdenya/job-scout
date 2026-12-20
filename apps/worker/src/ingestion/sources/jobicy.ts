import type {
  Instant,
  SourceIdentity,
  StatusMemberCheck,
  UUID,
} from '@job-scout/core';
import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceError,
  SourceGet,
} from '../config.ts';
import type { AttemptRequest } from '../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../source-error.ts';
import { normalizeJobicyVacancy } from './jobicy-vacancy.ts';
import {
  cursorSchema,
  decodeJobicyPage,
  type JobicyPage,
} from './jobicy-wire.ts';

export function jobicyFeedRequest(
  settings: SettingsFor<'jobicy'>,
  cursor: string | null,
): AttemptRequest {
  const url = new URL(settings.feedEndpoint);
  const { count, geo, industry } = settings.filters;
  url.searchParams.set('count', String(count));
  url.searchParams.set('geo', geo);
  url.searchParams.set('industry', industry);
  if (cursor !== null) {
    url.searchParams.set('cursor', cursor);
  }

  return { source: 'jobicy', phase: 'feed', url: url.href };
}

type InspectPage = (page: JobicyPage) => SourceErrorCode | null;

export async function readJobicyPage(
  input: FeedPageInput<'jobicy'>,
  get: SourceGet,
  inspectPage?: InspectPage,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  if (!Number.isSafeInteger(remainingItems) || remainingItems <= 0) {
    return { ok: false, returnedCount: null, error: { kind: 'item_cap' } };
  }
  if (
    cursor !== null &&
    (cursor.kind !== 'opaque' || !cursorSchema.safeParse(cursor.value).success)
  ) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    };
  }

  const response = await get(
    jobicyFeedRequest(settings, cursor?.value ?? null),
  );
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    const error = parsed.success ? parsed.data : { kind: 'transport' as const };
    return { ok: false, returnedCount: null, error };
  }

  const decoded = decodeJobicyPage(
    response.body,
    Math.min(settings.filters.count, remainingItems),
    cursor?.value ?? null,
  );
  if (!decoded.ok) {
    return decoded;
  }

  const { page } = decoded;
  const returnedCount = page.jobs.length;
  const stop = inspectPage?.(page);
  if (stop !== null && stop !== undefined) {
    return { ok: false, returnedCount, error: { kind: stop } };
  }

  const items = page.jobs.map((job) => normalizeJobicyVacancy(job, input));
  return { ok: true, returnedCount, items, next: page.next };
}

export interface StatusCheckInput {
  records: readonly SourceIdentity[];
  observedAt: Instant;
  runId: UUID;
  policyRevision: string;
}

export type StatusResult =
  | { ok: true; checks: readonly StatusMemberCheck[] }
  | { ok: false; error: SourceError };

export const jobicyFeedAdapter: FeedSourceAdapter<'jobicy'> & {
  checkStatus(input: StatusCheckInput, get: SourceGet): Promise<StatusResult>;
} = {
  key: 'jobicy',
  readPage: readJobicyPage,
  checkStatus() {
    throw new Error('Issue #10: checkStatus is not implemented');
  },
};
