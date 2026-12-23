import {
  attemptFailureSchema,
  attemptReceiptSchema,
  ingestionInstantSchema,
  type AttemptFailure,
  type AttemptReceipt,
  type Instant,
  type StopCode,
} from '@job-scout/core';
import type { Lease, StatusBatchContext } from '@job-scout/firestore';
import type {
  AttemptInput,
  AttemptRequest,
  AttemptResponse,
  AttemptResult,
} from './http-contracts.ts';
import type { RunIngestionDeps } from './run-contracts.ts';

type AttemptOutcome =
  | { kind: 'unconfirmed'; reason: StopCode; uncertain: boolean }
  | {
      kind: 'completed';
      result: AttemptResult;
      stop: StopCode | null;
      retryable: boolean;
      retryNotBefore: Instant | null;
    };

export interface FeedAttempts {
  sequence: number;
  count: number;
  bytes: number;
  lastStartMs: number | null;
  retryNotBefore: Instant | null;
}

function retryAfter(response: AttemptResponse | null): Instant | null {
  if (response?.status !== 429 && response?.status !== 503) {
    return null;
  }
  const { headersAt, retryAfter } = response;
  if (
    retryAfter?.kind === 'http_date' &&
    ingestionInstantSchema.safeParse(retryAfter.at).success
  ) {
    return retryAfter.at;
  }
  let seconds = response.status === 429 ? 60 : null;
  if (
    retryAfter?.kind === 'delay_seconds' &&
    Number.isSafeInteger(retryAfter.seconds) &&
    retryAfter.seconds >= 0
  ) {
    seconds = retryAfter.seconds;
  }
  if (seconds === null) {
    return null;
  }
  const date = new Date(Date.parse(headersAt) + seconds * 1000);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function classify(
  result: AttemptResult,
  hasCursor: boolean,
): { stop: StopCode | null; retryable: boolean } {
  const status = result.response?.status;
  const failure =
    result.kind === 'failed' || result.kind === 'not_dispatched'
      ? result.reason
      : null;
  if (failure === 'cancelled') {
    return { stop: failure, retryable: false };
  }
  if (status === 401 || status === 402 || status === 403) {
    return { stop: 'access_denied', retryable: false };
  }
  if (status === 400) {
    return {
      stop: hasCursor ? 'cursor_rejected' : 'invalid_query',
      retryable: false,
    };
  }
  if (failure !== null && failure !== 'transport') {
    return { stop: failure, retryable: false };
  }
  if (status === 429) {
    return { stop: 'rate_limit', retryable: true };
  }
  if (status === 502 || status === 503 || status === 504) {
    return { stop: 'provider_unavailable', retryable: true };
  }
  if (result.kind === 'json_body') {
    return { stop: null, retryable: false };
  }
  if (failure === 'transport') {
    return {
      stop: 'transport',
      retryable: status === undefined || (status >= 200 && status < 300),
    };
  }
  return { stop: 'http_error', retryable: false };
}

function toReceipt(result: AttemptResult): AttemptReceipt | null {
  const parsed = attemptReceiptSchema.safeParse({
    outcome: result.kind,
    failure:
      result.kind === 'failed' || result.kind === 'not_dispatched'
        ? result.reason
        : null,
    status: result.response?.status ?? null,
    bytesRead: result.bytesRead,
    retryNotBefore: retryAfter(result.response),
  });
  return parsed.success ? parsed.data : null;
}

function unsent(reason: AttemptFailure): AttemptResult {
  return { kind: 'not_dispatched', reason, bytesRead: 0, response: null };
}

export async function runDurableAttempt({
  deps,
  state,
  lease,
  runId,
  signal,
  request,
  requestOrdinal,
  attemptNumber,
  maxBodyBytes,
  deadlineMs,
  currentBlock,
  batch,
}: {
  deps: RunIngestionDeps;
  state: FeedAttempts;
  lease: Lease;
  runId: string;
  signal: AbortSignal;
  request: AttemptRequest;
  requestOrdinal: number;
  attemptNumber: 1 | 2;
  maxBodyBytes: number;
  deadlineMs: number;
  currentBlock: () => StopCode | null;
  batch?: StatusBatchContext;
}): Promise<AttemptOutcome> {
  if (
    (request.source === 'himalayas' && request.phase === 'status') ||
    (request.phase === 'status') !== (batch !== undefined)
  ) {
    return { kind: 'unconfirmed', reason: 'invalid_target', uncertain: false };
  }
  const { repository } = deps;
  const input = {
    lease,
    runId,
    source: request.source,
    sequence: state.sequence,
    requestOrdinal,
    attemptNumber,
    maxBodyBytes,
  } as const;
  const reservation = await repository.reserveAttempt(
    request.phase === 'status'
      ? {
          ...input,
          phase: 'status',
          statusMemberCount: request.statusMemberCount,
        }
      : { ...input, phase: 'feed', statusMemberCount: null },
    batch,
  );
  if (!reservation.ok) {
    return {
      kind: 'unconfirmed',
      reason: reservation.reason,
      uncertain: reservation.reason === 'commit_uncertain',
    };
  }
  state.sequence += 1;
  state.count += 1;
  if (
    reservation.attemptId.runId !== runId ||
    reservation.attemptId.source !== request.source ||
    reservation.attemptId.phase !== request.phase ||
    reservation.attemptId.requestOrdinal !== requestOrdinal ||
    reservation.attemptId.attemptNumber !== attemptNumber ||
    reservation.maxBodyBytes !== maxBodyBytes
  ) {
    return { kind: 'unconfirmed', reason: 'step_conflict', uncertain: true };
  }

  const gate: { open: boolean; started: boolean; stop: StopCode | null } = {
    open: true,
    started: false,
    stop: null,
  };
  const canStart = () => gate.open && !gate.started;
  function blocked(): StopCode | null {
    if (signal.aborted) {
      return 'cancelled';
    }
    return (
      currentBlock() ?? (deps.elapsedMs() >= deadlineMs ? 'timeout' : null)
    );
  }
  function deny(reason: StopCode) {
    gate.stop = reason;
    const safe = attemptFailureSchema.safeParse(reason);
    return {
      started: false as const,
      reason: safe.success ? safe.data : ('admission_refused' as const),
    };
  }

  const authorizeAndStart: AttemptInput['authorizeAndStart'] = async (
    start,
  ) => {
    if (!canStart()) {
      return { started: false, reason: 'admission_refused' };
    }
    const before = blocked();
    if (before !== null) {
      return deny(before);
    }
    const admission = await repository.checkAttemptAdmission({
      lease,
      attemptId: reservation.attemptId,
      deadlineMs,
    });
    if (!canStart()) {
      return { started: false, reason: 'admission_refused' };
    }
    if (!admission.ok) {
      return deny(admission.reason);
    }
    const after = blocked();
    if (after !== null) {
      return deny(after);
    }
    gate.started = true;
    state.lastStartMs = deps.elapsedMs();
    return { started: true, response: await start() };
  };

  let result: AttemptResult;
  try {
    result = await deps.attempt({
      request,
      attemptId: reservation.attemptId,
      deadlineMs,
      maxBodyBytes,
      signal,
      authorizeAndStart,
    });
  } catch {
    if (gate.started) {
      return {
        kind: 'unconfirmed',
        reason: 'commit_uncertain',
        uncertain: true,
      };
    }
    result = unsent(signal.aborted ? 'cancelled' : 'transport');
  } finally {
    gate.open = false;
  }
  if (gate.stop === 'commit_uncertain') {
    return { kind: 'unconfirmed', reason: gate.stop, uncertain: true };
  }
  const receipt = toReceipt(result);
  if (
    receipt === null ||
    receipt.bytesRead > maxBodyBytes ||
    gate.started === (result.kind === 'not_dispatched')
  ) {
    return { kind: 'unconfirmed', reason: 'commit_uncertain', uncertain: true };
  }
  if (
    result.kind === 'json_body' &&
    result.body.byteLength !== receipt.bytesRead
  ) {
    return { kind: 'unconfirmed', reason: 'commit_uncertain', uncertain: true };
  }
  const commit = await repository.commitAttemptReceipt({
    lease,
    attemptId: reservation.attemptId,
    sequence: state.sequence,
    receipt,
  });
  if (commit.kind === 'uncertain' || commit.kind === 'refused') {
    return { kind: 'unconfirmed', reason: commit.reason, uncertain: true };
  }
  state.sequence += 1;
  state.bytes +=
    request.phase === 'feed'
      ? commit.delta.feedBytes
      : commit.delta.statusBytes;
  const knownWait = commit.delta.retryNotBefore;
  if (
    knownWait !== null &&
    (state.retryNotBefore === null || knownWait > state.retryNotBefore)
  ) {
    state.retryNotBefore = knownWait;
  }
  const classified = classify(
    result,
    new URL(request.url).searchParams.has('cursor'),
  );
  const stop = signal.aborted ? 'cancelled' : (gate.stop ?? classified.stop);
  return {
    kind: 'completed',
    result,
    stop,
    retryable: classified.retryable && stop === classified.stop,
    retryNotBefore: state.retryNotBefore,
  };
}
