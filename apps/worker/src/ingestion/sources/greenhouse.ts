import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../config.ts';
import type { AttemptRequest } from '../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../source-error.ts';
import { normalizeGreenhouseVacancy } from './greenhouse-vacancy.ts';
import {
  decodeGreenhousePage,
  type GreenhousePage,
} from './greenhouse-wire.ts';

const ISOLATED_BOARD_ERRORS: ReadonlySet<SourceErrorCode> = new Set([
  'http_error',
  'provider_unavailable',
  'invalid_envelope',
  'invalid_media_type',
  'body_limit',
  'timeout',
  'transport',
]);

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
  const url = `${settings.feedEndpoint}/${boardToken}/jobs?content=true`;
  return { source: 'greenhouse', phase: 'feed', url };
}

type InspectPage = (page: GreenhousePage) => SourceErrorCode | null;

function nextBoardCursor(currentPage: number, totalBoards: number) {
  return currentPage < totalBoards
    ? { kind: 'page' as const, value: currentPage + 1 }
    : null;
}

export async function readGreenhousePage(
  input: FeedPageInput<'greenhouse'>,
  get: SourceGet,
  inspectPage?: InspectPage,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  const { boards, departmentIncludeKeywords } = settings.filters;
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
    if (ISOLATED_BOARD_ERRORS.has(error.kind)) {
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

  const decoded = decodeGreenhousePage(
    response.body,
    remainingItems,
    currentPage,
    boards.length,
    departmentIncludeKeywords,
  );
  if (!decoded.ok) {
    if (ISOLATED_BOARD_ERRORS.has(decoded.error.kind)) {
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

  const items = page.jobs.map((job) =>
    normalizeGreenhouseVacancy(job, boardToken, input),
  );
  return { ok: true, returnedCount, items, next: page.next };
}

export const greenhouseFeedAdapter: FeedSourceAdapter<'greenhouse'> = {
  key: 'greenhouse',
  readPage: readGreenhousePage,
};
