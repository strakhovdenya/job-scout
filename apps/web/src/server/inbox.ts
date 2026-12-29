import 'server-only';
import {
  INBOX_DEFAULT_LIMIT,
  loadRuntimeConfig,
  type InboxSnapshot,
} from '@job-scout/core';
import { createFirestore, readInboxSnapshot } from '@job-scout/firestore';

export interface LoadInboxResult {
  readonly snapshot: InboxSnapshot;
  readonly errorMessage: string | null;
}

const EMPTY_SNAPSHOT: InboxSnapshot = {
  latestRun: null,
  items: [],
  limit: INBOX_DEFAULT_LIMIT,
  truncated: false,
  skippedOrphanCount: 0,
  skippedMalformedCount: 0,
};

/**
 * Loads the bounded read-only Job Inbox snapshot on the server.
 * Failures return an empty snapshot with a safe, non-sensitive error message.
 */
export async function loadInboxSnapshot(options?: {
  readonly limit?: number;
}): Promise<LoadInboxResult> {
  let db: ReturnType<typeof createFirestore> | null = null;
  try {
    const config = loadRuntimeConfig(process.env);
    db = createFirestore(config, process.env);
    const snapshot = await readInboxSnapshot(db, options);
    return {
      snapshot,
      errorMessage: null,
    };
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        severity: 'ERROR',
        service: 'web',
        operation: 'inbox.load',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    return {
      snapshot: EMPTY_SNAPSHOT,
      errorMessage:
        'Unable to load the job inbox right now. Please try again later.',
    };
  } finally {
    if (db !== null) {
      await db.terminate().catch(() => undefined);
    }
  }
}
