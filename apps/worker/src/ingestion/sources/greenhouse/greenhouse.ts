import { z } from 'zod';
import type {
  FeedPageInput,
  FeedSourceAdapter,
  ItemResult,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../../config.ts';
import type { AttemptRequest } from '../../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../../source-error.ts';
import { normalizeGreenhouseVacancy } from './greenhouse-vacancy.ts';
import {
  decodeGreenhouseIndexPage,
  decodeGreenhouseJobDetail,
  type GreenhousePage,
} from './greenhouse-wire.ts';

export const DEFAULT_MAX_DETAIL_FETCHES = 300;

const ISOLATED_ERRORS: ReadonlySet<SourceErrorCode> = new Set([
  'http_error',
  'provider_unavailable',
  'invalid_envelope',
  'invalid_media_type',
  'body_limit',
  'timeout',
  'transport',
]);

const positiveJobIdSchema = z.int().positive();

export function greenhouseFeedRequest(
  settings: SettingsFor<'greenhouse'>,
  pageNumber: number,
): AttemptRequest {
  const boardToken = settings.filters.boards[pageNumber - 1];
  if (boardToken === undefined) {
    throw new RangeError(
      `Greenhouse pageNumber ${String(pageNumber)} is out of bounds`,
    );
  }
  const url = `${settings.feedEndpoint}/${boardToken}/departments`;
  return { source: 'greenhouse', phase: 'feed', url };
}

export function greenhouseDetailRequest(
  settings: SettingsFor<'greenhouse'>,
  boardToken: string,
  jobId: number,
): AttemptRequest {
  const url = `${settings.feedEndpoint}/${boardToken}/jobs/${String(jobId)}`;
  return { source: 'greenhouse', phase: 'feed', url };
}

type InspectPage = (page: GreenhousePage) => SourceErrorCode | null;

export interface GreenhouseReadOptions {
  readonly fetchDetail?: SourceGet | undefined;
  readonly remainingDetailFetches?: number | undefined;
}

function nextBoardCursor(currentPage: number, totalBoards: number) {
  return currentPage < totalBoards
    ? { kind: 'page' as const, value: currentPage + 1 }
    : null;
}

function hasInlineContent(job: unknown): boolean {
  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return false;
  }
  const { content } = job as Record<string, unknown>;
  return typeof content === 'string' && content.trim().length > 0;
}

function extractNumericJobId(job: unknown): number | null {
  if (typeof job !== 'object' || job === null || Array.isArray(job)) {
    return null;
  }
  const parsed = positiveJobIdSchema.safeParse(
    (job as Record<string, unknown>).id,
  );
  return parsed.success ? parsed.data : null;
}

export async function readGreenhousePage(
  input: FeedPageInput<'greenhouse'>,
  get: SourceGet,
  inspectPage?: InspectPage,
  options?: GreenhouseReadOptions,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  const { boards } = settings.filters;
  if (!Number.isSafeInteger(remainingItems) || remainingItems <= 0) {
    return { ok: false, returnedCount: null, error: { kind: 'item_cap' } };
  }

  let currentPage = 1;
  if (cursor !== null) {
    if (
      cursor.kind !== 'page' ||
      !Number.isSafeInteger(cursor.value) ||
      cursor.value < 1 ||
      cursor.value > boards.length
    ) {
      return {
        ok: false,
        returnedCount: null,
        error: { kind: 'invalid_cursor' },
      };
    }
    currentPage = cursor.value;
  }

  const boardToken = boards[currentPage - 1];
  if (boardToken === undefined) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    };
  }

  const response = await get(greenhouseFeedRequest(settings, currentPage));
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    const error = parsed.success ? parsed.data : { kind: 'transport' as const };
    if (ISOLATED_ERRORS.has(error.kind)) {
      return {
        ok: true,
        returnedCount: 0,
        items: [],
        next: nextBoardCursor(currentPage, boards.length),
        skippedBoardError: error.kind,
      };
    }
    return { ok: false, returnedCount: null, error };
  }

  const decoded = decodeGreenhouseIndexPage(
    response.body,
    remainingItems,
    currentPage,
    boards.length,
    settings.filters,
  );
  if (!decoded.ok) {
    if (ISOLATED_ERRORS.has(decoded.error.kind)) {
      return {
        ok: true,
        returnedCount: 0,
        items: [],
        next: nextBoardCursor(currentPage, boards.length),
        skippedBoardError: decoded.error.kind,
      };
    }
    return decoded;
  }

  const { page } = decoded;
  const returnedCount = page.jobs.length;
  const stop = inspectPage?.(page);
  if (stop !== null && stop !== undefined) {
    return { ok: false, returnedCount, error: { kind: stop } };
  }

  const fetchDetail = options?.fetchDetail;
  let remainingDetailFetches =
    options?.remainingDetailFetches ??
    settings.budgets.maxDetailFetches ??
    DEFAULT_MAX_DETAIL_FETCHES;
  let detailFetchesUsed = 0;

  const items: ItemResult[] = [];
  for (const job of page.jobs) {
    if (fetchDetail === undefined || hasInlineContent(job)) {
      items.push(normalizeGreenhouseVacancy(job, boardToken, input));
      continue;
    }

    const jobId = extractNumericJobId(job);
    if (jobId === null) {
      items.push(normalizeGreenhouseVacancy(job, boardToken, input));
      continue;
    }

    if (remainingDetailFetches <= 0) {
      continue;
    }

    remainingDetailFetches -= 1;
    detailFetchesUsed += 1;

    const detailResponse = await fetchDetail(
      greenhouseDetailRequest(settings, boardToken, jobId),
    );
    if (!detailResponse.ok) {
      const parsedError = sourceErrorSchema.safeParse(detailResponse.error);
      const error = parsedError.success
        ? parsedError.data
        : { kind: 'transport' as const };
      if (ISOLATED_ERRORS.has(error.kind)) {
        continue;
      }
      return { ok: false, returnedCount, error };
    }

    const decodedDetail = decodeGreenhouseJobDetail(detailResponse.body);
    if (!decodedDetail.ok) {
      continue;
    }

    items.push(
      normalizeGreenhouseVacancy(decodedDetail.job, boardToken, input),
    );
  }

  return {
    ok: true,
    returnedCount,
    items,
    next: page.next,
    detailFetchesUsed,
  };
}

export const greenhouseFeedAdapter: FeedSourceAdapter<'greenhouse'> = {
  key: 'greenhouse',
  readPage: readGreenhousePage,
};
