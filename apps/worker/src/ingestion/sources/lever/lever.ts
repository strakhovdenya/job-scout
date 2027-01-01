import type {
  FeedPageInput,
  FeedSourceAdapter,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../../config.ts';
import type { AttemptRequest } from '../../http-contracts.ts';
import { sourceErrorSchema, type SourceErrorCode } from '../../source-error.ts';
import { normalizeLeverVacancy } from './lever-vacancy.ts';
import { decodeLeverPage, type LeverPage } from './lever-wire.ts';

const DEFAULT_EU_FEED_ENDPOINT = 'https://api.eu.lever.co/v0/postings';

const ISOLATED_ERRORS: ReadonlySet<SourceErrorCode> = new Set([
  'http_error',
  'provider_unavailable',
  'invalid_envelope',
  'invalid_media_type',
  'body_limit',
  'timeout',
  'transport',
]);

interface LeverBoardTarget {
  readonly region: 'global' | 'eu';
  readonly site: string;
}

function listLeverBoardTargets(
  settings: SettingsFor<'lever'>,
): LeverBoardTarget[] {
  const targets: LeverBoardTarget[] = [];
  for (const site of settings.filters.boards ?? []) {
    targets.push({ region: 'global', site });
  }
  for (const site of settings.filters.euBoards ?? []) {
    targets.push({ region: 'eu', site });
  }
  return targets;
}

export function leverFeedRequest(
  settings: SettingsFor<'lever'>,
  pageNumber: number,
): AttemptRequest {
  const target = listLeverBoardTargets(settings)[pageNumber - 1];
  if (target === undefined) {
    throw new RangeError(
      `Lever pageNumber ${String(pageNumber)} is out of bounds`,
    );
  }
  const baseEndpoint =
    target.region === 'global'
      ? settings.feedEndpoint
      : (settings.euFeedEndpoint ?? DEFAULT_EU_FEED_ENDPOINT);
  const url = `${baseEndpoint}/${target.site}?mode=json`;
  return { source: 'lever', phase: 'feed', url };
}

type InspectPage = (page: LeverPage) => SourceErrorCode | null;

function nextBoardCursor(currentPage: number, totalBoards: number) {
  return currentPage < totalBoards
    ? { kind: 'page' as const, value: currentPage + 1 }
    : null;
}

export async function readLeverPage(
  input: FeedPageInput<'lever'>,
  get: SourceGet,
  inspectPage?: InspectPage,
): Promise<PageResult> {
  const { settings, remainingItems, cursor } = input;
  const targets = listLeverBoardTargets(settings);
  if (!Number.isSafeInteger(remainingItems) || remainingItems <= 0) {
    return { ok: false, returnedCount: null, error: { kind: 'item_cap' } };
  }

  let currentPage = 1;
  if (cursor !== null) {
    if (
      cursor.kind !== 'page' ||
      !Number.isSafeInteger(cursor.value) ||
      cursor.value < 1 ||
      cursor.value > targets.length
    ) {
      return {
        ok: false,
        returnedCount: null,
        error: { kind: 'invalid_cursor' },
      };
    }
    currentPage = cursor.value;
  }

  const target = targets[currentPage - 1];
  if (target === undefined) {
    return {
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    };
  }

  const response = await get(leverFeedRequest(settings, currentPage));
  if (!response.ok) {
    const parsed = sourceErrorSchema.safeParse(response.error);
    const error = parsed.success ? parsed.data : { kind: 'transport' as const };
    if (ISOLATED_ERRORS.has(error.kind)) {
      return {
        ok: true,
        returnedCount: 0,
        items: [],
        next: nextBoardCursor(currentPage, targets.length),
        skippedBoardError: error.kind,
      };
    }
    return { ok: false, returnedCount: null, error };
  }

  const decoded = decodeLeverPage(
    response.body,
    remainingItems,
    currentPage,
    targets.length,
    settings.filters,
  );
  if (!decoded.ok) {
    if (ISOLATED_ERRORS.has(decoded.error.kind)) {
      return {
        ok: true,
        returnedCount: 0,
        items: [],
        next: nextBoardCursor(currentPage, targets.length),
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
    normalizeLeverVacancy(job, target.site, input),
  );
  return { ok: true, returnedCount, items, next: page.next };
}

export const leverFeedAdapter: FeedSourceAdapter<'lever'> = {
  key: 'lever',
  readPage: readLeverPage,
};
