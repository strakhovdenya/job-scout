import { isDeepStrictEqual } from 'node:util';
import type { EffectiveSourceSettings, PageCursor } from './config.ts';
import {
  createPreviewAttempts,
  type PreviewAttemptDeps,
} from './preview-attempts.ts';
import type { SourceErrorCode } from './source-error.ts';
import { readJobicyPage } from './sources/jobicy/jobicy.ts';
import { normalizedJobicyId } from './sources/jobicy/jobicy-vacancy.ts';

type ReadySettings = Extract<
  EffectiveSourceSettings,
  { kind: 'fixture_ready'; source: 'jobicy' }
>;
type PreviewStop = SourceErrorCode | 'exhausted' | 'page_cap';

function recognizedIds(jobs: readonly unknown[]): string | null {
  const ids = new Set<string>();
  for (const job of jobs) {
    if (typeof job === 'object' && job !== null) {
      if ('id' in job) {
        const id = normalizedJobicyId(job.id);
        if (id !== null) {
          ids.add(id);
        }
      } else if ('guid' in job && typeof job.guid === 'string') {
        ids.add(job.guid);
      }
    }
  }
  return ids.size > 0 ? JSON.stringify([...ids].sort()) : null;
}

export function createPageHistory() {
  const cursors = new Set<string>();
  const idSets = new Set<string>();
  const payloads: (readonly unknown[])[] = [];
  return ({
    jobs,
    next,
  }: {
    jobs: readonly unknown[];
    next: PageCursor | null;
  }): SourceErrorCode | null => {
    const cursorKey =
      next === null ? null : `${next.kind}:${String(next.value)}`;
    if (cursorKey !== null && cursors.has(cursorKey)) {
      return 'repeated_cursor';
    }
    if (jobs.length > 0) {
      const ids = recognizedIds(jobs);
      if (ids !== null && idSets.has(ids)) {
        return 'repeated_page';
      }
      try {
        if (payloads.some((previous) => isDeepStrictEqual(previous, jobs))) {
          return 'repeated_page';
        }
      } catch (error) {
        if (error instanceof RangeError) {
          return 'invalid_envelope';
        }
        throw error;
      }
      payloads.push(jobs);
      if (ids !== null) {
        idSets.add(ids);
      }
    }
    if (cursorKey !== null) {
      cursors.add(cursorKey);
    }
    return null;
  };
}

export async function previewJobicy(
  { settings, policyRevision }: ReadySettings,
  observedAt: string,
  runId: string,
  deps: PreviewAttemptDeps,
  commandDeadlineMs: number,
) {
  const { budgets } = settings;
  const attempts = createPreviewAttempts(
    deps,
    budgets,
    runId,
    commandDeadlineMs,
  );
  const inspectHistory = createPageHistory();
  let pages = 0;
  let returnedItems = 0;
  let validatedItems = 0;
  let rejectedItems = 0;
  let cursor: PageCursor | null = null;

  const summarize = (stopReason: PreviewStop) => {
    let outcome: 'success' | 'bounded' | 'partial' | 'failed' | 'cancelled';
    switch (stopReason) {
      case 'exhausted':
        outcome = 'success';
        break;
      case 'cancelled':
        outcome = 'cancelled';
        break;
      case 'page_cap':
      case 'item_cap':
      case 'attempt_cap':
      case 'byte_cap':
      case 'time_cap':
        outcome = 'bounded';
        break;
      default:
        outcome = validatedItems > 0 ? 'partial' : 'failed';
    }

    return {
      ...attempts.counts(),
      returnedItems,
      validatedItems,
      rejectedItems,
      stopReason,
      outcome,
    };
  };

  for (;;) {
    const timeStop = attempts.timeStop();
    if (timeStop !== null) {
      return summarize(timeStop);
    }
    if (pages >= budgets.maxPages) {
      return summarize('page_cap');
    }
    const remainingItems = budgets.maxRecords - returnedItems;
    if (remainingItems <= 0) {
      return summarize('item_cap');
    }
    const budgetStop = attempts.budgetStop();
    if (budgetStop !== null) {
      return summarize(budgetStop);
    }

    const page = await readJobicyPage(
      { settings, cursor, remainingItems, observedAt, runId, policyRevision },
      attempts.get,
      (page) => attempts.timeStop() ?? inspectHistory(page),
    );
    returnedItems += page.returnedCount ?? 0;
    if (!page.ok) {
      return summarize(page.error.kind);
    }

    pages += 1;
    for (const item of page.items) {
      if (item.ok) {
        validatedItems += 1;
      } else {
        rejectedItems += 1;
      }
    }
    const processingStop = attempts.timeStop();
    if (processingStop !== null) {
      return summarize(processingStop);
    }
    if (page.next === null) {
      return summarize('exhausted');
    }
    cursor = page.next;
  }
}
