import { randomUUID } from 'node:crypto';
import {
  createIngestionCommand,
  createIngestionRepository,
  expireForegroundVacancies,
  finishForegroundCleanup,
  type createFirestore,
  type SourceRankingRepository,
} from '@job-scout/firestore';
import type { EffectiveSourceSettings } from '../ingestion/config.ts';
import { createHttpAttempt } from '../ingestion/http.ts';
import { runIngestionPass } from '../ingestion/run.ts';
import type { RunIngestionInput } from '../ingestion/run-contracts.ts';
import type { ForegroundEffects } from './contracts.ts';

export function collectForeground(
  db: ReturnType<typeof createFirestore>,
  input: {
    readonly datasetId: string;
    readonly settings: Extract<
      EffectiveSourceSettings,
      { kind: 'fixture_ready' }
    >;
    readonly deadlineMs: number;
    readonly recordLimit: number;
    readonly cleanDerivatives: SourceRankingRepository['cleanDerivatives'];
  } & Pick<RunIngestionInput, 'settings' | 'signal'> &
    (
      | Pick<Extract<RunIngestionInput, { mode: 'offline' }>, 'mode' | 'target'>
      | Pick<
          Extract<RunIngestionInput, { mode: 'owner_first_test' }>,
          'mode' | 'target'
        >
    ),
  effects: ForegroundEffects,
) {
  const { datasetId, settings, deadlineMs } = input;
  const now = () => new Date(effects.utcNow()).toISOString();
  const command = createIngestionCommand(
    Math.min(deadlineMs, effects.now() + 420_000),
    true,
  );
  const repository = createIngestionRepository(db, {
    now,
    elapsedMs: effects.now,
    createDatasetId: () => datasetId,
    command,
  });
  const attempt = createHttpAttempt({
    now,
    elapsedMs: effects.now,
    lookup: effects.lookupSource,
    dispatch: effects.dispatchSource,
    isAllowedTarget({ source, phase, url }) {
      if (settings.source === 'jobicy') {
        const endpoint =
          phase === 'feed'
            ? settings.settings.feedEndpoint
            : settings.settings.statusEndpoint;
        return source === 'jobicy' && url.origin + url.pathname === endpoint;
      }
      return (
        source === 'himalayas' &&
        phase === 'feed' &&
        url.origin + url.pathname === settings.settings.feedEndpoint
      );
    },
    scheduleTimeout(delayMs, onTimeout) {
      const timer = setTimeout(onTimeout, delayMs);
      return () => {
        clearTimeout(timer);
      };
    },
  });
  return runIngestionPass(input, {
    repository,
    statusRepository: repository,
    command,
    foregroundCadence: true,
    attempt,
    now,
    elapsedMs: effects.now,
    createRunId: randomUUID,
    sleep: effects.wait,
    jitterMs: () => 0,
    async runDueMaintenance({ lease, signal, deadlineMs }) {
      if (signal.aborted || effects.now() >= deadlineMs) {
        return { kind: 'cleanup_pending', reason: 'time_cap' };
      }
      const cost = {
        reads: input.recordLimit + 3,
        writes: 2,
        deletes: input.recordLimit,
      };
      const hold = command.tryReserve('work', cost);
      if (!hold) {
        return { kind: 'cleanup_pending', reason: 'firestore_cap' };
      }
      hold.charge(cost);
      const removed = await expireForegroundVacancies(db, {
        datasetId,
        lease,
        utcNow: effects.utcNow,
        limit: input.recordLimit,
      });
      if (removed === null) {
        return { kind: 'cleanup_pending', reason: 'cleanup_pending' };
      }
      if (removed === 0) {
        return { kind: 'ready' };
      }
      const cleaned = await input.cleanDerivatives({
        limit: input.recordLimit,
        deadlineMs,
        remaining: { reads: 25_000, writes: 6_000, deletes: 3_000 },
        continuation: null,
      });
      if (
        cleaned.kind !== 'verified' ||
        !(await finishForegroundCleanup(db, {
          datasetId,
          lease,
          utcNow: effects.utcNow,
        }))
      ) {
        return { kind: 'cleanup_pending', reason: 'cleanup_pending' };
      }
      return { kind: 'maintenance_only' };
    },
  });
}
