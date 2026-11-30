import {
  attemptIdSchema,
  committedDeltaSchema,
  fetchedDeltaSchema,
  type HealthTrack,
  type IngestionRun,
  type SourceRunResult,
} from '@job-scout/core';
import {
  IngestionRepositoryError,
  type SourceConclusion,
  type TrackConclusion,
} from './contracts.ts';
import type { Progress, StoredRun, StoredSource } from './documents.ts';

export function sourceProgress(run: StoredRun): {
  summary: SourceRunResult;
  progress: Progress;
} {
  const [summary] = run.sources;
  const [progress] = run.progress;
  if (summary === undefined || progress === undefined) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return { summary, progress };
}

export function isRunSeed(run: IngestionRun): boolean {
  const [source] = run.sources;
  if (run.result !== 'running' || source === undefined) {
    return false;
  }
  const {
    feedAttempts,
    statusAttempts,
    retryAttempts,
    feedBytes,
    statusBytes,
    pendingStatusCount,
    deferredFeedCount,
  } = source;
  const counts = [
    ...Object.keys(fetchedDeltaSchema.shape),
    ...Object.keys(committedDeltaSchema.shape),
  ];
  return (
    counts.every((field) => Reflect.get(source, field) === 0) &&
    feedAttempts === 0 &&
    statusAttempts === 0 &&
    retryAttempts === 0 &&
    feedBytes === 0 &&
    statusBytes === 0 &&
    pendingStatusCount === 0 &&
    deferredFeedCount === 0 &&
    !source.accountingIncomplete &&
    source.collectionOutcome === 'not_applicable' &&
    source.statusOutcome === 'not_applicable' &&
    source.stopCodes.length === 0
  );
}

function applyOutstanding(source: StoredSource, run: StoredRun): StoredSource {
  const { progress } = sourceProgress(run);
  const outstanding = progress.outstandingAttempt;
  const marker = source.statusApplication;
  let nextMarker = marker;
  if (
    marker.batch?.id.runId === run.id &&
    marker.batch.appliedCount < marker.batch.memberCount
  ) {
    const receipt = progress.lastStep;
    const allUnsent =
      receipt?.operation === 'commit_attempt_receipt' &&
      receipt.attemptId.phase === 'status' &&
      receipt.attemptId.requestOrdinal === marker.batch.id.requestOrdinal &&
      receipt.attemptId.attemptNumber === 1 &&
      receipt.receipt.outcome === 'not_dispatched';
    nextMarker = allUnsent
      ? { batch: null, recoveryRequired: marker.recoveryRequired }
      : { ...marker, recoveryRequired: true };
  }
  const nextReceipt =
    outstanding === null
      ? source.retryReceiptUncertain
      : attemptIdSchema.parse(outstanding.attemptId);
  return {
    ...source,
    retryReceiptUncertain: nextReceipt,
    statusApplication: nextMarker,
  };
}

export function interruptRun(
  run: StoredRun,
  source: StoredSource,
  now: string,
) {
  const { summary, progress } = sourceProgress(run);
  const interrupted: StoredRun = {
    ...run,
    result: 'interrupted',
    endedAt: now,
    finalization: { kind: 'takeover' },
    sources: [
      {
        ...summary,
        accountingIncomplete:
          summary.accountingIncomplete || progress.outstandingAttempt !== null,
        deferredFeedCount: null,
      },
    ],
  };
  return { run: interrupted, source: applyOutstanding(source, run) };
}

function isOperational(track: TrackConclusion): boolean {
  return (
    (track.outcome === 'failed' || track.outcome === 'partial') &&
    track.errorClass !== null &&
    track.errorClass !== 'access'
  );
}

function finishTrack(
  track: HealthTrack,
  conclusion: TrackConclusion,
  now: string,
  useful: boolean,
): HealthTrack {
  if (conclusion.outcome === 'success') {
    return {
      ...track,
      lastSuccessAt: now,
      consecutiveFailures: 0,
      lastErrorClass: null,
    };
  }
  if (isOperational(conclusion)) {
    return {
      ...track,
      consecutiveFailures: track.consecutiveFailures + 1,
      lastErrorClass: conclusion.errorClass,
      lastUsefulPartialAt: useful ? now : track.lastUsefulPartialAt,
    };
  }
  if (conclusion.errorClass === 'access') {
    return { ...track, lastErrorClass: 'access' };
  }
  return track;
}

export function settleRun(
  run: StoredRun,
  source: StoredSource,
  conclusion: SourceConclusion,
  cancelled: boolean,
  cleanupPending: boolean,
  now: string,
) {
  const { summary, progress } = sourceProgress(run);
  const useful =
    summary.newRecords > 0 ||
    summary.modifiedRecords > 0 ||
    summary.unchangedRecords > 0 ||
    summary.dateOnlyRecords > 0;
  const incomplete =
    summary.accountingIncomplete || progress.outstandingAttempt !== null;
  const nextSource = applyOutstanding(source, run);
  const { collection, status } = conclusion;
  const applicable = [collection, status].filter(
    ({ outcome }) => outcome !== 'not_applicable',
  );
  const allSucceeded =
    applicable.length > 0 &&
    applicable.every(({ outcome }) => outcome === 'success');
  const operational = applicable.some(isOperational);
  const hasFailure = applicable.some(({ outcome }) => outcome === 'failed');
  const hasPartial = applicable.some(
    ({ outcome }) =>
      outcome === 'bounded' || outcome === 'deferred' || outcome === 'partial',
  );
  let result: IngestionRun['result'] = 'failed';
  if (cancelled) {
    result = 'cancelled';
  } else if (hasFailure) {
    result = useful ? 'partial' : 'failed';
  } else if (
    hasPartial ||
    incomplete ||
    cleanupPending ||
    nextSource.retryReceiptUncertain !== null ||
    (collection.outcome !== 'not_applicable' &&
      conclusion.feedRemainder === 'unknown') ||
    (status.outcome !== 'not_applicable' &&
      nextSource.statusApplication.batch !== null)
  ) {
    result = 'partial';
  } else if (allSucceeded) {
    result = 'success';
  }

  let consecutiveOperationalFailures = source.consecutiveOperationalFailures;
  if (operational) {
    consecutiveOperationalFailures += 1;
  } else if (allSucceeded && result === 'success') {
    consecutiveOperationalFailures = 0;
  }
  const collectionHealth = finishTrack(
    source.collection,
    collection,
    now,
    result === 'partial' && useful,
  );
  if (result === 'partial' && useful) {
    collectionHealth.lastUsefulPartialAt = now;
  }
  const updatedSource: StoredSource = {
    ...nextSource,
    blockedReason: applicable.some(({ errorClass }) => errorClass === 'access')
      ? 'access_denied'
      : source.blockedReason,
    suspensionReason:
      consecutiveOperationalFailures >= 3
        ? 'operational_failures'
        : source.suspensionReason,
    consecutiveOperationalFailures,
    collection: collectionHealth,
    status: finishTrack(source.status, status, now, false),
  };
  const updatedSummary: SourceRunResult = {
    ...summary,
    collectionOutcome: collection.outcome,
    statusOutcome: status.outcome,
    stopCodes: conclusion.stopCodes,
    pendingStatusCount: source.retainedCount,
    deferredFeedCount:
      conclusion.feedRemainder === 'known' ? summary.deferredFeedCount : null,
    accountingIncomplete: incomplete,
  };
  return {
    run: { ...run, result, endedAt: now, sources: [updatedSummary] },
    source: updatedSource,
  };
}
