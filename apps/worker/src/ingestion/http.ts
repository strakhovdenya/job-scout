import { attemptFailureSchema, type AttemptFailure } from '@job-scout/core';
import type {
  AttemptInput,
  AttemptResponse,
  AttemptResult,
  AuthorizeDispatch,
  DispatchBodyReader,
  DispatchResponse,
  HttpAttemptDeps,
} from './http-contracts.ts';
import {
  inspectBodyHeaders,
  parseRetryAfter,
} from './http-response-headers.ts';
import { isPublicAddress, parseAttemptTarget } from './http-target.ts';

export type {
  AttemptInput,
  AttemptRequest,
  AttemptResponse,
  AttemptResult,
  AuthorizeDispatch,
  DispatchBodyReader,
  DispatchResponse,
  HttpAttemptDeps,
  HttpsDispatch,
} from './http-contracts.ts';
export { createNodeHttpsDispatch } from './node-https-dispatch.ts';

const REQUEST_HEADERS = Object.freeze({
  accept: 'application/json',
  'accept-encoding': 'identity',
  'user-agent': 'JobScout',
});

function notDispatched(reason: AttemptFailure): AttemptResult {
  return { kind: 'not_dispatched', reason, bytesRead: 0, response: null };
}

function createAttemptDeadline(deps: HttpAttemptDeps, input: AttemptInput) {
  const controller = new AbortController();
  let interruptionReason: 'cancelled' | 'timeout' | undefined;

  const stop = (reason: 'cancelled' | 'timeout') => {
    if (interruptionReason !== undefined) {
      return;
    }

    interruptionReason = reason;
    controller.abort();
  };

  const cancel = () => {
    stop('cancelled');
  };
  const remainingMs = () => input.deadlineMs - deps.elapsedMs();

  const checkInterruption = () => {
    if (input.signal.aborted) {
      stop('cancelled');
    } else if (remainingMs() <= 0) {
      stop('timeout');
    }

    return interruptionReason;
  };

  const signal = controller.signal;
  const waitFor = <T>(operation: Promise<T>): Promise<T> => {
    const { promise: interruption, reject } = Promise.withResolvers<never>();
    const onAbort = () => {
      reject(new Error('HTTP attempt interrupted'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }

    return Promise.race([operation, interruption]).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  };

  return {
    signal,
    checkInterruption,
    waitFor,
    startTimer() {
      input.signal.addEventListener('abort', cancel, { once: true });
      return deps.scheduleTimeout(remainingMs(), () => {
        stop('timeout');
      });
    },
    dispose() {
      input.signal.removeEventListener('abort', cancel);
      controller.abort();
    },
  };
}

function observeRejection<T>(promise: Promise<T>): Promise<T> {
  // An authorizer may abandon the promise, even after initiating the request.
  void promise.catch(() => undefined);
  return promise;
}

function concatenateChunks(
  chunks: readonly Uint8Array[],
  sizeBytes: number,
): Uint8Array {
  const body = new Uint8Array(sizeBytes);
  let offsetBytes = 0;
  for (const chunk of chunks) {
    body.set(chunk, offsetBytes);
    offsetBytes += chunk.length;
  }

  return body;
}

interface AttemptExchange {
  hasStarted: boolean;
  isActive: boolean;
  bodyReader: DispatchBodyReader | null;
  responseMetadata: AttemptResponse | null;
  dispatchedResponse: DispatchResponse | null;
}

function createDispatchAdmission(
  deps: Pick<HttpAttemptDeps, 'dispatch' | 'now'>,
  target: { url: URL; address: string },
  deadline: ReturnType<typeof createAttemptDeadline>,
  exchange: AttemptExchange,
) {
  let isOpen = true;

  const acceptHeaders = (response: DispatchResponse): DispatchResponse => {
    if (!exchange.isActive) {
      response.body.close();
      throw new Error('HTTP response arrived after attempt completion');
    }

    // Keep the reader for cleanup even if capturing or validating the headers fails.
    exchange.bodyReader = response.body;
    const headersAt = deps.now();
    if (
      !Number.isInteger(response.status) ||
      response.status < 200 ||
      response.status > 599
    ) {
      throw new Error('Invalid HTTP response status');
    }

    // The authorizer can hold this response before returning its decision.
    exchange.responseMetadata = {
      status: response.status,
      headersAt,
      retryAfter: parseRetryAfter(response.retryAfter, headersAt),
    };
    exchange.dispatchedResponse = response;
    return response;
  };

  const start = (): Promise<DispatchResponse> => {
    if (!isOpen || exchange.hasStarted || deadline.checkInterruption()) {
      return observeRejection(
        Promise.reject(new Error('HTTP dispatch is no longer authorized')),
      );
    }

    // Mark the attempt before dispatch. The call must start synchronously under admission.
    exchange.hasStarted = true;
    try {
      const { url, address } = target;
      const delivery = deps.dispatch({
        url: url.href,
        serverName: url.hostname,
        address,
        headers: REQUEST_HEADERS,
        signal: deadline.signal,
      });
      return observeRejection(delivery.then(acceptHeaders));
    } catch (error) {
      const failure =
        error instanceof Error
          ? error
          : new Error('HTTPS dispatch failed', { cause: error });
      return observeRejection(Promise.reject(failure));
    }
  };

  const close = () => {
    isOpen = false;
  };

  return { start, close };
}

export function createHttpAttempt(
  deps: HttpAttemptDeps,
): (input: AttemptInput) => Promise<AttemptResult> {
  return async (attemptInput) => {
    const input = { ...attemptInput };
    if (input.signal.aborted) {
      return notDispatched('cancelled');
    }

    if (
      !Number.isFinite(input.deadlineMs) ||
      input.deadlineMs > Number.MAX_SAFE_INTEGER
    ) {
      return notDispatched('invalid_target');
    }

    if (!Number.isSafeInteger(input.maxBodyBytes) || input.maxBodyBytes <= 0) {
      return notDispatched('body_limit');
    }

    const deadline = createAttemptDeadline(deps, input);
    const initialInterruption = deadline.checkInterruption();
    if (initialInterruption) {
      return notDispatched(initialInterruption);
    }

    const exchange: AttemptExchange = {
      hasStarted: false,
      isActive: true,
      bodyReader: null,
      responseMetadata: null,
      dispatchedResponse: null,
    };
    let bytesRead = 0;
    let clearAttemptTimer: (() => void) | undefined;

    const fail = (reason: AttemptFailure): AttemptResult => {
      if (!exchange.hasStarted) {
        return notDispatched(reason);
      }

      return {
        kind: 'failed',
        reason,
        bytesRead,
        response: exchange.responseMetadata,
      };
    };

    try {
      const url = parseAttemptTarget(input.request, input.attemptId);
      if (url === null) {
        return fail('invalid_target');
      }

      const { source, phase } = input.request;
      if (!deps.isAllowedTarget({ source, phase, url: new URL(url) })) {
        return fail('invalid_target');
      }

      const interruptionBeforeLookup = deadline.checkInterruption();
      if (interruptionBeforeLookup) {
        return fail(interruptionBeforeLookup);
      }

      clearAttemptTimer = deadline.startTimer();
      const interruptionAfterTimer = deadline.checkInterruption();
      if (interruptionAfterTimer) {
        return fail(interruptionAfterTimer);
      }

      const resolvedAddresses = await deadline.waitFor(
        deps.lookup(url.hostname, deadline.signal),
      );
      const interruptionAfterLookup = deadline.checkInterruption();
      if (interruptionAfterLookup) {
        return fail(interruptionAfterLookup);
      }

      // Reject the entire lookup result if any address is prohibited, then pin one address.
      const pinnedAddress = resolvedAddresses[0];
      if (
        pinnedAddress === undefined ||
        !resolvedAddresses.every(isPublicAddress)
      ) {
        return fail('address_blocked');
      }

      const dispatchAdmission = createDispatchAdmission(
        deps,
        { url, address: pinnedAddress },
        deadline,
        exchange,
      );
      let decision: Awaited<ReturnType<AuthorizeDispatch>>;
      try {
        const interruptionBeforeAdmission = deadline.checkInterruption();
        if (interruptionBeforeAdmission) {
          return fail(interruptionBeforeAdmission);
        }

        const admission = input.authorizeAndStart(dispatchAdmission.start);
        // Close the window on settlement and also when cancellation interrupts the wait.
        decision = await deadline.waitFor(
          admission.finally(dispatchAdmission.close),
        );
      } finally {
        dispatchAdmission.close();
      }

      const interruptionAfterAdmission = deadline.checkInterruption();
      if (interruptionAfterAdmission) {
        return fail(interruptionAfterAdmission);
      }

      if (!decision.started) {
        const refusal = attemptFailureSchema.safeParse(decision.reason);
        if (refusal.success) {
          return fail(refusal.data);
        }

        return fail('admission_refused');
      }

      const { dispatchedResponse, bodyReader, responseMetadata } = exchange;
      // Only the response delivered by this attempt can authorize a body read.
      if (
        dispatchedResponse === null ||
        decision.response !== dispatchedResponse ||
        bodyReader === null ||
        responseMetadata === null
      ) {
        return fail('admission_refused');
      }

      const { status } = responseMetadata;
      if (status >= 300 && status < 400) {
        return fail('redirect');
      }

      const isSuccessStatus = status < 300;
      const bodyHeaders = inspectBodyHeaders(
        dispatchedResponse,
        isSuccessStatus,
        input.maxBodyBytes,
      );
      if (!bodyHeaders.ok) {
        return fail(bodyHeaders.reason);
      }

      const { declaredLength } = bodyHeaders;
      const bodyChunks: Uint8Array[] = [];
      while (bytesRead < input.maxBodyBytes && !bodyReader.isExhausted()) {
        const interruptionBeforeRead = deadline.checkInterruption();
        if (interruptionBeforeRead) {
          return fail(interruptionBeforeRead);
        }

        const remainingBytes = input.maxBodyBytes - bytesRead;
        const chunk = await deadline.waitFor(
          bodyReader.read(remainingBytes, deadline.signal),
        );
        if (chunk === null) {
          break;
        }

        if (chunk.length === 0 || chunk.length > remainingBytes) {
          return fail('transport');
        }

        bytesRead += chunk.length;
        if (isSuccessStatus) {
          bodyChunks.push(chunk);
        }
      }

      const interruptionAfterRead = deadline.checkInterruption();
      if (interruptionAfterRead) {
        return fail(interruptionAfterRead);
      }

      // At the byte limit, confirm framing without consuming another byte.
      if (!bodyReader.isExhausted()) {
        if (bytesRead === input.maxBodyBytes) {
          return fail('body_limit');
        }

        return fail('transport');
      }

      if (declaredLength !== null && bytesRead !== declaredLength) {
        return fail('transport');
      }

      if (!isSuccessStatus) {
        return { kind: 'http_error', response: responseMetadata, bytesRead };
      }

      const body = concatenateChunks(bodyChunks, bytesRead);
      return { kind: 'json_body', response: responseMetadata, bytesRead, body };
    } catch {
      return fail(deadline.checkInterruption() ?? 'transport');
    } finally {
      exchange.isActive = false;
      deadline.dispose();
      clearAttemptTimer?.();
      exchange.bodyReader?.close();
    }
  };
}
