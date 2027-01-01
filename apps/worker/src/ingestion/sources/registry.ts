import type { SourceKey, WorkerJobConfig } from '@job-scout/core';
import type {
  EffectiveSourceSettings,
  FeedPageInput,
  PageCursor,
  PageResult,
  SettingsFor,
  SourceGet,
} from '../config.ts';
import type { SourceErrorCode } from '../source-error.ts';
import { readAshbyPage } from './ashby/ashby.ts';
import {
  DEFAULT_MAX_DETAIL_FETCHES,
  readGreenhousePage,
} from './greenhouse/greenhouse.ts';
import { readHimalayasPage } from './himalayas/himalayas.ts';
import { readJobicyPage } from './jobicy/jobicy.ts';
import { readLeverPage } from './lever/lever.ts';

export type ReadySourceSettings = Extract<
  EffectiveSourceSettings,
  { kind: 'fixture_ready' }
>;

export interface SourceStrategyContext<S extends SourceKey> {
  readonly input: FeedPageInput<S>;
  readonly get: SourceGet;
  readonly inspectPage: (page: {
    jobs: readonly unknown[];
    next: PageCursor | null;
  }) => SourceErrorCode | null;
  readonly fetchDetail?: SourceGet | undefined;
  readonly remainingDetailFetches?: number | undefined;
}

export interface SourceStrategy<S extends SourceKey> {
  readonly key: S;
  readonly commitMode: 'inline' | 'deferred_batches';
  readonly failIfAllBoardsSkipped: boolean;
  readonly maxDetailFetches?: (settings: SettingsFor<S>) => number;
  expectedItems(settings: SettingsFor<S>): number;
  isAllowedTarget(
    settings: SettingsFor<S>,
    target: { source: SourceKey; phase: 'feed' | 'status'; url: URL },
  ): boolean;
  applyPrefilter?(
    settings: SettingsFor<S>,
    prefilter: WorkerJobConfig['prefilter'],
  ): SettingsFor<S>;
  readPage(context: SourceStrategyContext<S>): Promise<PageResult>;
}

const GREENHOUSE_DETAIL_ID_PATTERN = /^[1-9]\d{0,18}$/u;

function isAllowedGreenhousePath(
  pathname: string,
  boards: readonly string[],
): boolean {
  for (const token of boards) {
    if (pathname === `/v1/boards/${token}/departments`) {
      return true;
    }
    const detailPrefix = `/v1/boards/${token}/jobs/`;
    if (
      pathname.startsWith(detailPrefix) &&
      GREENHOUSE_DETAIL_ID_PATTERN.test(pathname.slice(detailPrefix.length))
    ) {
      return true;
    }
  }
  return false;
}

function mergeKeywordUnion(
  base: readonly string[] | undefined,
  inherited: readonly string[] | undefined,
): string[] | undefined {
  if (
    (base === undefined || base.length === 0) &&
    (inherited === undefined || inherited.length === 0)
  ) {
    return base === undefined ? undefined : [...base];
  }
  const merged = new Set<string>();
  for (const keyword of base ?? []) {
    merged.add(keyword);
  }
  for (const keyword of inherited ?? []) {
    merged.add(keyword);
  }
  return [...merged];
}

function mergeBoardPrefilter<
  F extends {
    readonly departmentIncludeKeywords?: string[] | undefined;
    readonly departmentExcludeKeywords?: string[] | undefined;
    readonly titleIncludeKeywords?: string[] | undefined;
    readonly titleExcludeKeywords?: string[] | undefined;
    readonly locationIncludeKeywords?: string[] | undefined;
    readonly seniorityExcludeKeywords?: string[] | undefined;
  },
>(filters: F, prefilter: WorkerJobConfig['prefilter']): F {
  if (prefilter === undefined) {
    return filters;
  }
  const departmentIncludeKeywords = mergeKeywordUnion(
    filters.departmentIncludeKeywords,
    prefilter.departmentIncludeKeywords,
  );
  const departmentExcludeKeywords = mergeKeywordUnion(
    filters.departmentExcludeKeywords,
    prefilter.departmentExcludeKeywords,
  );
  const titleIncludeKeywords = mergeKeywordUnion(
    filters.titleIncludeKeywords,
    prefilter.titleIncludeKeywords,
  );
  const titleExcludeKeywords = mergeKeywordUnion(
    filters.titleExcludeKeywords,
    prefilter.titleExcludeKeywords,
  );
  const locationIncludeKeywords = mergeKeywordUnion(
    filters.locationIncludeKeywords,
    prefilter.locationIncludeKeywords,
  );
  const seniorityExcludeKeywords = mergeKeywordUnion(
    filters.seniorityExcludeKeywords,
    prefilter.seniorityExcludeKeywords,
  );
  return {
    ...filters,
    ...(departmentIncludeKeywords === undefined
      ? {}
      : { departmentIncludeKeywords }),
    ...(departmentExcludeKeywords === undefined
      ? {}
      : { departmentExcludeKeywords }),
    ...(titleIncludeKeywords === undefined ? {} : { titleIncludeKeywords }),
    ...(titleExcludeKeywords === undefined ? {} : { titleExcludeKeywords }),
    ...(locationIncludeKeywords === undefined
      ? {}
      : { locationIncludeKeywords }),
    ...(seniorityExcludeKeywords === undefined
      ? {}
      : { seniorityExcludeKeywords }),
  };
}

const jobicyStrategy: SourceStrategy<'jobicy'> = {
  key: 'jobicy',
  commitMode: 'inline',
  failIfAllBoardsSkipped: false,
  expectedItems: (settings) => settings.filters.count,
  isAllowedTarget(settings, target) {
    const endpoint =
      target.phase === 'feed' ? settings.feedEndpoint : settings.statusEndpoint;
    return (
      target.source === 'jobicy' &&
      target.url.origin + target.url.pathname === endpoint
    );
  },
  readPage: (context) =>
    readJobicyPage(context.input, context.get, context.inspectPage),
};

const himalayasStrategy: SourceStrategy<'himalayas'> = {
  key: 'himalayas',
  commitMode: 'inline',
  failIfAllBoardsSkipped: false,
  expectedItems: (settings) => settings.filters.count,
  isAllowedTarget: (settings, target) =>
    target.source === 'himalayas' &&
    target.phase === 'feed' &&
    target.url.origin + target.url.pathname === settings.feedEndpoint,
  readPage: (context) =>
    readHimalayasPage(context.input, context.get, context.inspectPage),
};

const greenhouseStrategy: SourceStrategy<'greenhouse'> = {
  key: 'greenhouse',
  commitMode: 'deferred_batches',
  failIfAllBoardsSkipped: true,
  maxDetailFetches: (settings) =>
    settings.budgets.maxDetailFetches ?? DEFAULT_MAX_DETAIL_FETCHES,
  expectedItems: () => 0,
  isAllowedTarget: (settings, target) =>
    target.source === 'greenhouse' &&
    target.phase === 'feed' &&
    target.url.origin === 'https://boards-api.greenhouse.io' &&
    isAllowedGreenhousePath(target.url.pathname, settings.filters.boards),
  applyPrefilter: (settings, prefilter) => ({
    ...settings,
    filters: mergeBoardPrefilter(settings.filters, prefilter),
  }),
  readPage: (context) =>
    readGreenhousePage(context.input, context.get, context.inspectPage, {
      fetchDetail: context.fetchDetail,
      remainingDetailFetches: context.remainingDetailFetches,
    }),
};

const ashbyStrategy: SourceStrategy<'ashby'> = {
  key: 'ashby',
  commitMode: 'deferred_batches',
  failIfAllBoardsSkipped: true,
  expectedItems: () => 0,
  isAllowedTarget(settings, target) {
    if (
      target.source !== 'ashby' ||
      target.phase !== 'feed' ||
      target.url.origin !== 'https://api.ashbyhq.com' ||
      target.url.search !== ''
    ) {
      return false;
    }
    for (const token of settings.filters.boards) {
      if (target.url.pathname === `/posting-api/job-board/${token}`) {
        return true;
      }
    }
    return false;
  },
  applyPrefilter: (settings, prefilter) => ({
    ...settings,
    filters: mergeBoardPrefilter(settings.filters, prefilter),
  }),
  readPage: (context) =>
    readAshbyPage(context.input, context.get, context.inspectPage),
};

const leverStrategy: SourceStrategy<'lever'> = {
  key: 'lever',
  commitMode: 'deferred_batches',
  failIfAllBoardsSkipped: true,
  expectedItems: () => 0,
  isAllowedTarget(settings, target) {
    if (
      target.source !== 'lever' ||
      target.phase !== 'feed' ||
      target.url.search !== '?mode=json'
    ) {
      return false;
    }
    let allowedBoards: readonly string[] | undefined;
    if (target.url.origin === 'https://api.lever.co') {
      allowedBoards = settings.filters.boards;
    } else if (target.url.origin === 'https://api.eu.lever.co') {
      allowedBoards = settings.filters.euBoards;
    }
    if (allowedBoards === undefined) {
      return false;
    }
    for (const site of allowedBoards) {
      if (target.url.pathname === `/v0/postings/${site}`) {
        return true;
      }
    }
    return false;
  },
  applyPrefilter: (settings, prefilter) => ({
    ...settings,
    filters: mergeBoardPrefilter(settings.filters, prefilter),
  }),
  readPage: (context) =>
    readLeverPage(context.input, context.get, context.inspectPage),
};

export const SOURCE_STRATEGIES: {
  readonly [K in SourceKey]: SourceStrategy<K>;
} = {
  jobicy: jobicyStrategy,
  himalayas: himalayasStrategy,
  greenhouse: greenhouseStrategy,
  ashby: ashbyStrategy,
  lever: leverStrategy,
};

export const SOURCE_ORDER: readonly SourceKey[] = [
  'jobicy',
  'himalayas',
  'greenhouse',
  'ashby',
  'lever',
];

export function getSourceStrategy<S extends SourceKey>(
  source: S,
): SourceStrategy<S> {
  return SOURCE_STRATEGIES[source];
}

export function isAllowedForEffectiveSource(
  effective: ReadySourceSettings,
  target: { source: SourceKey; phase: 'feed' | 'status'; url: URL },
): boolean {
  const strategy = getSourceStrategy<typeof effective.source>(effective.source);
  return strategy.isAllowedTarget(effective.settings, target);
}

export function applyPrefilterForEffectiveSource(
  effective: ReadySourceSettings,
  prefilter: WorkerJobConfig['prefilter'],
): ReadySourceSettings {
  if (prefilter === undefined) {
    return effective;
  }
  const strategy = getSourceStrategy<typeof effective.source>(effective.source);
  if (strategy.applyPrefilter === undefined) {
    return { ...effective, prefilter };
  }
  const settings = strategy.applyPrefilter(effective.settings, prefilter);
  return { ...effective, settings, prefilter } as ReadySourceSettings;
}

export function expectedItemsForEffectiveSource(
  effective: ReadySourceSettings,
): number {
  const strategy = getSourceStrategy<typeof effective.source>(effective.source);
  return strategy.expectedItems(effective.settings);
}

export function maxDetailFetchesForEffectiveSource(
  effective: ReadySourceSettings,
): number | null {
  const strategy = getSourceStrategy<typeof effective.source>(effective.source);
  return strategy.maxDetailFetches?.(effective.settings) ?? null;
}

export function readPageForEffectiveSource(
  effective: ReadySourceSettings,
  context: Omit<SourceStrategyContext<SourceKey>, 'input'> & {
    readonly input: Omit<FeedPageInput<SourceKey>, 'settings'>;
  },
): Promise<PageResult> {
  const strategy = getSourceStrategy<typeof effective.source>(effective.source);
  return strategy.readPage({
    ...context,
    input: {
      ...context.input,
      settings: effective.settings,
      ...(effective.prefilter === undefined
        ? {}
        : { prefilter: effective.prefilter }),
    },
  });
}
