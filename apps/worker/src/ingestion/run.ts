import {
  DEMO_PROJECT_PREFIX,
  ingestionRunSchema,
  safeSettingsSchema,
  type IngestionRun,
  type StopCode,
} from '@job-scout/core';
import {
  FINALIZATION_TIME_MS,
  IngestionFinalizationUncertain,
  IngestionRepositoryError,
  type Lease,
  type SourceConclusion,
} from '@job-scout/firestore';
import type {
  RunIngestionDeps,
  RunIngestionInput,
  RunPassResult,
  VerifiedFixtureTarget,
  VerifiedOwnerFirstTestTarget,
  VerifiedProductionTarget,
} from './run-contracts.ts';
import { feedConclusion, runFixtureFeed } from './run-feed.ts';
import { synchronizeJobicyStatus } from './run-status.ts';
import { bindStatusGet } from './run-status-attempt.ts';

export type * from './run-contracts.ts';

export {
  synchronizeJobicyStatus,
  type StatusSyncResult,
} from './run-status.ts';

export function isVerifiedFixtureTarget(
  value: unknown,
): value is VerifiedFixtureTarget {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).length !== 3 ||
    !('environment' in value) ||
    !('emulatorHost' in value) ||
    !('projectId' in value) ||
    value.emulatorHost !== '127.0.0.1:8080'
  ) {
    return false;
  }
  return (
    (value.environment === 'local' && value.projectId === 'demo-job-scout') ||
    (value.environment === 'test' && value.projectId === 'demo-job-scout-test')
  );
}

export function isVerifiedOwnerFirstTestTarget(
  value: unknown,
): value is VerifiedOwnerFirstTestTarget {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 3 &&
    'environment' in value &&
    (value.environment === 'local' || value.environment === 'test') &&
    'emulatorHost' in value &&
    value.emulatorHost === '127.0.0.1:8083' &&
    'projectId' in value &&
    value.projectId === 'demo-job-scout-first-test'
  );
}

export function isVerifiedProductionTarget(
  value: unknown,
): value is VerifiedProductionTarget {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(value).length !== 2 ||
    !('environment' in value) ||
    !('projectId' in value)
  ) {
    return false;
  }
  return (
    value.environment === 'production' &&
    typeof value.projectId === 'string' &&
    value.projectId.trim().length > 0 &&
    !value.projectId.startsWith(DEMO_PROJECT_PREFIX)
  );
}

function exitOnCancel(signal: AbortSignal): 130 | 143 {
  return signal.reason === 143 ? 143 : 130;
}

function createSeed(
  input: RunIngestionInput,
  runId: string,
  now: string,
): IngestionRun {
  const { kind, enabled, policyState, policyRevision, blockReason, snapshot } =
    input.settings;
  const effectiveSettings = safeSettingsSchema.parse({
    kind,
    enabled,
    policyState,
    policyRevision,
    blockReason,
    snapshot,
  });
  return ingestionRunSchema.parse({
    id: runId,
    mode: 'offline',
    startedAt: now,
    endedAt: null,
    pilotId: null,
    slotId: null,
    result: 'running',
    sources: [
      {
        source: input.settings.source,
        effectiveSettings,
        collectionOutcome: 'not_applicable',
        statusOutcome: 'not_applicable',
        stopCodes: [],
        pages: 0,
        recordsReturned: 0,
        validatedFeedObservations: 0,
        invalidItems: 0,
        repeatItems: 0,
        newRecords: 0,
        modifiedRecords: 0,
        unchangedRecords: 0,
        dateOnlyRecords: 0,
        duplicatePairs: 0,
        openChecks: 0,
        closedChecks: 0,
        unknownChecks: 0,
        feedAttempts: 0,
        statusAttempts: 0,
        retryAttempts: 0,
        feedBytes: 0,
        statusBytes: 0,
        pendingStatusCount: 0,
        deferredFeedCount: 0,
        accountingIncomplete: false,
      },
    ],
  });
}

function terminalCode(
  result: IngestionRun['result'],
  signal: AbortSignal,
): 0 | 1 | 2 | 130 | 143 {
  switch (result) {
    case 'success':
      return 0;
    case 'partial':
      return 2;
    case 'cancelled':
      return exitOnCancel(signal);
    default:
      return 1;
  }
}

function errorReason(error: unknown): StopCode {
  if (
    error instanceof IngestionFinalizationUncertain ||
    error instanceof IngestionRepositoryError
  ) {
    return error.reason;
  }
  return 'storage_failure';
}

export async function runIngestionPass(
  input: RunIngestionInput,
  deps: RunIngestionDeps,
): Promise<RunPassResult> {
  if (
    !z.enum(['offline', 'owner_first_test', 'production']).safeParse(input.mode)
      .success
  ) {
    return { kind: 'refused', reason: 'live_mode_blocked', exitCode: 1 };
  }
  const expectedSettingsMode =
    input.mode === 'production' ? 'live_integration' : 'offline';
  if (input.settings.mode !== expectedSettingsMode) {
    return { kind: 'refused', reason: 'live_mode_blocked', exitCode: 1 };
  }
  let validTarget = false;
  if (input.mode === 'offline') {
    validTarget = isVerifiedFixtureTarget(input.target);
  } else if (input.mode === 'owner_first_test') {
    validTarget = isVerifiedOwnerFirstTestTarget(input.target);
  } else {
    validTarget = isVerifiedProductionTarget(input.target);
  }
  if (!validTarget) {
    return { kind: 'refused', reason: 'invalid_input', exitCode: 1 };
  }
  const sourceKey = input.settings.source;
  const { repository } = deps;
  const { signal } = input;
  const startedMs = deps.elapsedMs();
  const workDeadlineMs = deps.command.deadlineMs - FINALIZATION_TIME_MS;
  if (!Number.isFinite(workDeadlineMs) || !Number.isFinite(deps.elapsedMs())) {
    return { kind: 'refused', reason: 'invalid_input', exitCode: 1 };
  }
  const id = deps.createRunId();
  let seed: IngestionRun;
  try {
    seed = createSeed(input, id, deps.now());
  } catch {
    return { kind: 'refused', reason: 'invalid_settings', exitCode: 1 };
  }

  const uncertain = (reason: StopCode): RunPassResult => ({
    kind: 'uncertain',
    runId: id,
    reason,
    exitCode: signal.aborted ? exitOnCancel(signal) : 1,
  });
  let lease: Lease | null = null;
  let active = false;

  try {
    const acquired = await repository.acquireLease(deps.createRunId());
    if (!acquired.ok) {
      return { kind: 'refused', reason: acquired.reason, exitCode: 1 };
    }
    lease = acquired.lease;
    const maintenance = await deps.runDueMaintenance({
      lease,
      now: deps.now(),
      deadlineMs: workDeadlineMs,
      signal,
    });
    const admission = await repository.startRun(lease, seed);
    if (admission.kind === 'refused') {
      const released = lease;
      lease = null;
      await repository.releaseLease(released);
      return { kind: 'refused', reason: admission.reason, exitCode: 1 };
    }
    if (admission.kind === 'uncertain' || admission.kind === 'replayed') {
      return uncertain('commit_uncertain');
    }
    active = true;

    let conclusion: SourceConclusion;
    if (signal.aborted) {
      conclusion = feedConclusion(['cancelled'], false, sourceKey);
    } else if (maintenance.kind === 'cleanup_pending') {
      conclusion = feedConclusion(
        ['cleanup_pending', maintenance.reason],
        false,
        sourceKey,
      );
    } else if (maintenance.kind === 'maintenance_only') {
      conclusion = {
        ...feedConclusion(['exhausted'], false, sourceKey),
        collection: { outcome: 'not_applicable', errorClass: null },
      };
    } else if (input.settings.kind !== 'fixture_ready') {
      conclusion = feedConclusion(
        [input.settings.blockReason],
        false,
        sourceKey,
      );
    } else {
      const health = (await repository.readHealth()).find(
        (source) => source.source === sourceKey,
      );
      const settings = input.settings;
      const lastCollection = health?.collection.lastAttemptAt;
      const cadenceDeferred =
        deps.foregroundCadence === true &&
        lastCollection !== null &&
        lastCollection !== undefined &&
        Date.parse(deps.now()) - Date.parse(lastCollection) < 86_400_000;
      const feed =
        health?.statusApplication.recoveryRequired || cadenceDeferred
          ? null
          : await runFixtureFeed({
              deps,
              lease,
              runId: id,
              settings,
              signal,
              health,
              workDeadlineMs,
            });
      if (feed?.uncertain) {
        return uncertain(feed.conclusion.stopCodes[0] ?? 'commit_uncertain');
      }
      conclusion = feed?.conclusion ?? {
        ...feedConclusion(
          [cadenceDeferred ? 'rate_wait' : 'blocked'],
          false,
          sourceKey,
        ),
        collection: {
          outcome: cadenceDeferred ? 'deferred' : 'not_applicable',
          errorClass: null,
        },
      };
      if (
        settings.source === 'jobicy' &&
        deps.statusRepository !== undefined &&
        !conclusion.stopCodes.includes('cleanup_pending')
      ) {
        const deadlineMs = Math.min(
          workDeadlineMs,
          startedMs + settings.settings.budgets.maxElapsedMs,
        );
        const status = await synchronizeJobicyStatus(
          { lease, runId: id, settings, signal },
          {
            repository: deps.statusRepository,
            now: deps.now,
            elapsedMs: deps.elapsedMs,
            deadlineMs,
            command: deps.command,
            ...(deps.foregroundCadence ? { respectCadence: true } : {}),
            firstOrdinal: feed?.nextOrdinal ?? 0,
            ...bindStatusGet({
              deps,
              lease,
              runId: id,
              signal,
              settings,
              deadlineMs,
              feedState: feed?.state ?? null,
              health,
            }),
          },
        );
        const statusStop = status.stopCodes[0] ?? 'exhausted';
        if (statusStop === 'commit_uncertain') {
          return uncertain(statusStop);
        }
        conclusion = {
          ...conclusion,
          status: feedConclusion([statusStop], status.appliedCount > 0)
            .collection,
          stopCodes: [
            ...new Set([...conclusion.stopCodes, ...status.stopCodes]),
          ],
        };
      }
    }
    const cancelled =
      signal.aborted || conclusion.collection.outcome === 'cancelled';
    const run = await repository.finishRun(lease, id, {
      kind: cancelled ? 'cancel' : 'finish',
      sources: [conclusion],
    });
    if (run.result === 'running' || run.result === 'interrupted') {
      return uncertain('commit_uncertain');
    }
    const released = lease;
    lease = null;
    await repository.releaseLease(released);
    return {
      kind: 'completed',
      run,
      exitCode: terminalCode(run.result, signal),
    };
  } catch (error) {
    const reason = errorReason(error);
    if (active || reason === 'commit_uncertain') {
      return uncertain(reason);
    }
    if (lease !== null) {
      try {
        await repository.releaseLease(lease);
      } catch (releaseError) {
        return uncertain(errorReason(releaseError));
      }
    }
    return { kind: 'refused', reason, exitCode: 1 };
  }
}
import { z } from 'zod';
