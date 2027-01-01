import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../../config.ts';
import type { AttemptRequest } from '../../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../../source-error.ts';
import { normalizeAshbyVacancy } from './ashby-vacancy.ts';
import { decodeAshbyPage, type AshbyPage } from './ashby-wire.ts';

const ISOLATED_ERRORS: ReadonlySet<SourceErrorCode> = new Set([
  'http_error',
  'provider_unavailable',
  'invalid_envelope',
  'invalid_media_type',
  'body_limit',
  'timeout',
  'transport',
]);

export function ashbyFeedRequest(
  settings: SettingsFor<'ashby'>,
  pageNumber: number,
): AttemptRequest {
  const boardName = settings.filters.boards[pageNumber - 1];
  if (boardName === undefined) {
    throw new RangeError(
      `Ashby pageNumber ${String(pageNumber)} is out of bounds`,
    );
  }
  const url = `${settings.feedEndpoint}/${boardName}`;
  return { source: 'ashby', phase: 'feed', url };
}

type InspectPage = (page: AshbyPage) => SourceErrorCode | null;

function nextBoardCursor(currentPage: number, totalBoards: number) {
  return currentPage < totalBoards
    ? { kind: 'page' as const, value: currentPage + 1 }
    : null;
}

export async function readAshbyPage(
  input: FeedPageInput<'ashby'>,
  get: SourceGet,
  inspectPage?: InspectPage,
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

  const boardName = boards[currentPage - 1];
  if (boardName === undefined) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    };
  }

  const response = await get(ashbyFeedRequest(settings, currentPage));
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

  const decoded = decodeAshbyPage(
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

  const items = page.jobs.map((job) =>
    normalizeAshbyVacancy(job, boardName, input),
  );
  return { ok: true, returnedCount, items, next: page.next };
}

export const ashbyFeedAdapter: FeedSourceAdapter<'ashby'> = {
  key: 'ashby',
  readPage: readAshbyPage,
};
