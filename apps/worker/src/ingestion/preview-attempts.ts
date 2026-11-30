import { attemptFailureSchema } from '@job-scout/core';
import type { SettingsFor, SourceGet } from './config.ts';
import type { AttemptInput, AttemptResult } from './http-contracts.ts';
import type { SourceErrorCode } from './source-error.ts';

export interface PreviewAttemptDeps {
  elapsedMs: () => number;
  signal: AbortSignal;
  attempt: (input: AttemptInput) => Promise<AttemptResult>;
}

function logicalFailure(
  kind: SourceErrorCode,
  httpStatus: number | null = null,
) {
  return { ok: false as const, error: { kind }, httpStatus };
}

function classifyFailure(
  result: Exclude<AttemptResult, { kind: 'json_body' }>,
  hasCursor: boolean,
): SourceErrorCode {
  const status = result.response?.status;
  let reason = null;
  if (result.kind !== 'http_error') {
    const parsed = attemptFailureSchema.safeParse(result.reason);
    reason = parsed.success ? parsed.data : 'transport';
  }
  if (reason !== null && reason !== 'transport') {
    return reason;
  }
  if (status === 401 || status === 402 || status === 403) {
    return 'access_denied';
  }
  if (status === 400 && hasCursor) {
    return 'cursor_rejected';
  }
  if (status === 429) {
    return 'rate_limit';
  }
  if (status === 502 || status === 503 || status === 504) {
    return 'provider_unavailable';
  }
  return reason ?? 'http_error';
}

export function createPreviewAttempts(
  deps: PreviewAttemptDeps,
  budget: SettingsFor<'jobicy'>['budgets'],
  runId: string,
  commandDeadlineMs: number,
) {
  const feedStartedMs = deps.elapsedMs();
  const previewDeadlineMs = Math.min(
    commandDeadlineMs,
    feedStartedMs + budget.maxElapsedMs,
    feedStartedMs + budget.feedElapsedMs,
  );
  let requests = 0;
  let admittedAttempts = 0;
  let bytesRead = 0;

  const remainingBytes = () =>
    Math.min(
      budget.maxFeedBodyBytes,
      budget.maxFeedBytes - bytesRead,
      budget.maxBytes - bytesRead,
    );

  const timeStop = (): 'cancelled' | 'time_cap' | null => {
    if (deps.signal.aborted) {
      return 'cancelled';
    }
    if (deps.elapsedMs() >= previewDeadlineMs) {
      return 'time_cap';
    }
    return null;
  };

  const budgetStop = (): 'attempt_cap' | 'byte_cap' | null => {
    if (
      admittedAttempts >= Math.min(budget.maxFeedAttempts, budget.maxAttempts)
    ) {
      return 'attempt_cap';
    }
    if (remainingBytes() <= 0) {
      return 'byte_cap';
    }
    return null;
  };

  const get: SourceGet = async (request) => {
    const stop = timeStop() ?? budgetStop();
    if (stop !== null) {
      return logicalFailure(stop);
    }
    if (request.source !== 'jobicy' || request.phase !== 'feed') {
      return logicalFailure('invalid_target');
    }

    const requestOrdinal = requests;
    requests += 1;
    const deadlineMs = Math.min(
      previewDeadlineMs,
      deps.elapsedMs() + budget.attemptTimeoutMs,
    );
    const maxBodyBytes = remainingBytes();

    const admission = { open: true, started: false };
    const authorizeAndStart: AttemptInput['authorizeAndStart'] = async (
      start,
    ) => {
      if (!admission.open || admission.started) {
        return { started: false, reason: 'admission_refused' };
      }
      if (deps.signal.aborted) {
        return { started: false, reason: 'cancelled' };
      }
      if (deps.elapsedMs() >= deadlineMs) {
        return { started: false, reason: 'timeout' };
      }
      admission.started = true;
      return { started: true, response: await start() };
    };

    admittedAttempts += 1;
    let result: AttemptResult;
    try {
      result = await deps.attempt({
        request,
        attemptId: {
          runId,
          source: request.source,
          phase: request.phase,
          requestOrdinal,
          attemptNumber: 1,
        },
        deadlineMs,
        maxBodyBytes,
        signal: deps.signal,
        authorizeAndStart,
      });
    } catch {
      return logicalFailure(deps.signal.aborted ? 'cancelled' : 'transport');
    } finally {
      admission.open = false;
    }

    const status = result.response?.status ?? null;
    if (deps.signal.aborted) {
      return logicalFailure('cancelled', status);
    }
    if (!Number.isSafeInteger(result.bytesRead) || result.bytesRead < 0) {
      return logicalFailure('transport', status);
    }
    bytesRead += result.bytesRead;
    if (result.bytesRead > maxBodyBytes) {
      return logicalFailure('body_limit', status);
    }

    if (result.kind !== 'json_body') {
      const failure = classifyFailure(
        result,
        new URL(request.url).searchParams.has('cursor'),
      );
      if (failure === 'timeout' && timeStop() === 'time_cap') {
        return logicalFailure('time_cap', status);
      }
      return logicalFailure(failure, status);
    }

    if (!admission.started || result.body.byteLength !== result.bytesRead) {
      return logicalFailure('transport', status);
    }
    const settledAtMs = deps.elapsedMs();
    if (settledAtMs >= deadlineMs) {
      const reason = settledAtMs >= previewDeadlineMs ? 'time_cap' : 'timeout';
      return logicalFailure(reason, status);
    }
    return {
      ok: true,
      body: result.body,
      headersAt: result.response.headersAt,
    };
  };

  return {
    get,
    timeStop,
    budgetStop,
    counts: () => ({ admittedAttempts, requests }),
  };
}
