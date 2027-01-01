import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../../config.ts';
import type { AttemptRequest } from '../../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../../source-error.ts';
import { normalizeHimalayasVacancy } from './himalayas-vacancy.ts';
import { decodeHimalayasPage, type HimalayasPage } from './himalayas-wire.ts';

export function himalayasFeedRequest(
  settings: SettingsFor<'himalayas'>,
  pageNumber: number,
): AttemptRequest {
  const url = new URL(settings.feedEndpoint);
  const { q, country, sort } = settings.filters;
  url.searchParams.set('q', q);
  url.searchParams.set('country', country);
  url.searchParams.set('sort', sort);
  url.searchParams.set('page', String(pageNumber));
  return { source: 'himalayas', phase: 'feed', url: url.href };
}

type InspectPage = (page: HimalayasPage) => SourceErrorCode | null;

export async function readHimalayasPage(
  input: FeedPageInput<'himalayas'>,
  get: SourceGet,
  inspectPage?: InspectPage,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  if (!Number.isSafeInteger(remainingItems) || remainingItems <= 0) {
    return { ok: false, returnedCount: null, error: { kind: 'item_cap' } };
  }
  let currentPage = 1;
  if (cursor !== null) {
    if (
      cursor.kind !== 'page' ||
      !Number.isSafeInteger(cursor.value) ||
      cursor.value < 1
    ) {
      return {
        ok: false,
        returnedCount: null,
        error: { kind: 'invalid_cursor' },
      };
    }
    currentPage = cursor.value;
  }

  const response = await get(himalayasFeedRequest(settings, currentPage));
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    const error = parsed.success ? parsed.data : { kind: 'transport' as const };
    return { ok: false, returnedCount: null, error };
  }

  const decoded = decodeHimalayasPage(
    response.body,
    Math.min(settings.filters.count, remainingItems),
    currentPage,
    input.prefilter,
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

  const items = page.jobs.map((job) => normalizeHimalayasVacancy(job, input));
  return { ok: true, returnedCount, items, next: page.next };
}

export const himalayasFeedAdapter: FeedSourceAdapter<'himalayas'> = {
  key: 'himalayas',
  readPage: readHimalayasPage,
};
