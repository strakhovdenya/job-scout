import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import {
  attemptFailureSchema,
  attemptIdSchema,
  type AttemptFailure,
  type AttemptId,
  type SourceKey,
} from '@job-scout/core';

export type AttemptRequest =
  | { source: SourceKey; phase: 'feed'; url: string }
  | { source: SourceKey; phase: 'status'; url: string; statusMemberCount: number };

export interface AttemptInput {
  request: AttemptRequest;
  attemptId: AttemptId;
  deadlineMs: number;
  maxBodyBytes: number;
  signal: AbortSignal;
  authorizeAndStart: AuthorizeDispatch;
}

export type AuthorizeDispatch = (
  start: () => Promise<DispatchResponse>,
) => Promise<
  { started: false; reason: AttemptFailure } | { started: true; response: DispatchResponse }
>;

export interface AttemptResponse {
  status: number;
  headersAt: string;
  retryAfter: { kind: 'delay_seconds'; seconds: number } | { kind: 'http_date'; at: string } | null;
}

export type AttemptResult =
  | { kind: 'not_dispatched'; reason: AttemptFailure; bytesRead: 0; response: null }
  | { kind: 'json_body'; response: AttemptResponse; bytesRead: number; body: Uint8Array }
  | { kind: 'http_error'; response: AttemptResponse; bytesRead: number }
  | { kind: 'failed'; reason: AttemptFailure; response: AttemptResponse | null; bytesRead: number };

export interface HttpAttemptDeps {
  isAllowedTarget(input: { source: SourceKey; phase: 'feed' | 'status'; url: URL }): boolean;
  lookup(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
  dispatch: HttpsDispatch;
  elapsedMs(): number;
  now(): string;
  scheduleTimeout(delayMs: number, onTimeout: () => void): () => void;
}

export type HttpsDispatch = (input: {
  url: string;
  address: string;
  serverName: string;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
}) => Promise<DispatchResponse>;

export interface DispatchResponse {
  status: number;
  retryAfter: readonly string[];
  contentType: readonly string[];
  contentEncoding: readonly string[];
  contentLength: readonly string[];
  body: DispatchBodyReader;
}

export interface DispatchBodyReader {
  read(maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null>;
  isExhausted(): boolean;
  close(): void;
}

const REQUEST_HEADERS = Object.freeze({
  accept: 'application/json',
  'accept-encoding': 'identity',
  'user-agent': 'JobScout',
});

const blockedIpv4 = new BlockList();
// IANA special-use, local, multicast and reserved space.
blockedIpv4.addSubnet('0.0.0.0', 8);
blockedIpv4.addSubnet('10.0.0.0', 8);
blockedIpv4.addSubnet('100.64.0.0', 10);
blockedIpv4.addSubnet('127.0.0.0', 8);
blockedIpv4.addSubnet('169.254.0.0', 16);
blockedIpv4.addSubnet('172.16.0.0', 12);
blockedIpv4.addSubnet('192.0.0.0', 24);
blockedIpv4.addSubnet('192.0.2.0', 24);
blockedIpv4.addSubnet('192.88.99.0', 24);
blockedIpv4.addSubnet('192.168.0.0', 16);
blockedIpv4.addSubnet('198.18.0.0', 15);
blockedIpv4.addSubnet('198.51.100.0', 24);
blockedIpv4.addSubnet('203.0.113.0', 24);
blockedIpv4.addSubnet('224.0.0.0', 3);

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
const blockedIpv6 = new BlockList();
blockedIpv6.addSubnet('2001::', 23, 'ipv6');
blockedIpv6.addSubnet('2001:db8::', 32, 'ipv6');
blockedIpv6.addSubnet('2002::', 16, 'ipv6');
blockedIpv6.addSubnet('3fff::', 20, 'ipv6');

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return !blockedIpv4.check(address);
  }

  if (family !== 6 || address.includes('%')) {
    return false;
  }

  // Restrict IPv6 to global unicast before checking its special-purpose ranges.
  return globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
}

function parseHttpsUrl(rawUrl: string): URL | null {
  // Check the original text before URL normalization can hide an empty fragment or userinfo.
  const authority = /^https:\/\/([^/?#]+)/i.exec(rawUrl)?.[1];
  if (!authority || authority.includes('@') || /[\s\\#]/.test(rawUrl)) {
    return null;
  }

  const url = URL.parse(rawUrl);
  if (url?.protocol !== 'https:' || url.username || url.password) {
    return null;
  }

  const hostname = url.hostname;
  if (hostname.startsWith('[') || isIP(hostname) !== 0) {
    return null;
  }

  return url;
}

function parseTarget(request: unknown, attemptId: AttemptId): URL | null {
  const identity = attemptIdSchema.safeParse(attemptId);
  if (!identity.success || typeof request !== 'object' || request === null) {
    return null;
  }

  if (
    !('source' in request) ||
    identity.data.source !== request.source ||
    !('phase' in request) ||
    identity.data.phase !== request.phase
  ) {
    return null;
  }

  if (request.phase === 'status') {
    if (
      !('statusMemberCount' in request) ||
      typeof request.statusMemberCount !== 'number' ||
      !Number.isSafeInteger(request.statusMemberCount) ||
      request.statusMemberCount < 1
    ) {
      return null;
    }
  }

  if (!('url' in request) || typeof request.url !== 'string') {
    return null;
  }

  const url = parseHttpsUrl(request.url);
  if (url?.port !== '') {
    return null;
  }

  return url;
}

function parseHttpDate(value: string, headersAt: string): string | null {
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) {
    return date.toISOString();
  }

  // Convert the two obsolete HTTP date formats to IMF-fixdate before checking the calendar.
  const asctimeMatch = /^(\w{3}) (\w{3}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  const rfc850Match = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  let canonicalDate: string;

  if (asctimeMatch) {
    const [, weekday, month, day, time, year] = asctimeMatch;
    const paddedDay = day?.padStart(2).replace(' ', '0');
    canonicalDate = `${weekday}, ${paddedDay} ${month} ${year} ${time} GMT`;
  } else if (rfc850Match) {
    const [, weekday, day, month, yearSuffix, time] = rfc850Match;
    const futureCutoff = new Date(headersAt);
    if (!Number.isFinite(futureCutoff.getTime())) {
      return null;
    }

    // Interpret a two-digit year more than 50 years ahead as its previous occurrence.
    futureCutoff.setUTCFullYear(futureCutoff.getUTCFullYear() + 50);
    const cutoffYear = futureCutoff.getUTCFullYear();
    let year = Math.floor(cutoffYear / 100) * 100 + Number(yearSuffix);
    const candidateDateMs = Date.parse(`${day} ${month} ${year} ${time} GMT`);
    if (candidateDateMs > futureCutoff.getTime()) {
      year -= 100;
    }

    canonicalDate = `${weekday?.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
    const parsed = new Date(canonicalDate);
    if (!Number.isFinite(parsed.getTime())) {
      return null;
    }

    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    if (weekdays[parsed.getUTCDay()] !== weekday) {
      return null;
    }
  } else {
    return null;
  }

  const parsed = new Date(canonicalDate);
  if (!Number.isFinite(parsed.getTime()) || parsed.toUTCString() !== canonicalDate) {
    return null;
  }

  return parsed.toISOString();
}

function parseRetryAfter(
  values: readonly string[],
  headersAt: string,
): AttemptResponse['retryAfter'] {
  if (values.length !== 1) {
    return null;
  }

  const value = values[0]?.trim();
  if (!value) {
    return null;
  }

  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds)) {
      return null;
    }

    return { kind: 'delay_seconds', seconds };
  }

  const at = parseHttpDate(value, headersAt);
  if (at === null) {
    return null;
  }

  return { kind: 'http_date', at };
}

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

function getDeclaredLength(values: readonly string[]): number | null {
  if (values.length === 0) {
    return null;
  }

  const value = values[0]?.trim();
  if (values.length !== 1 || !value || !/^\d+$/.test(value)) {
    throw new Error('Invalid HTTP response length');
  }

  return Number(value);
}

function checkJsonHeaders(response: DispatchResponse): AttemptFailure | null {
  const [contentType] = response.contentType;
  const [encoding] = response.contentEncoding;
  // A single JSON media type may carry token or quoted-string parameters.
  const jsonMediaType =
    /^application\/json(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+=(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"))*$/i;
  if (response.contentType.length !== 1 || !jsonMediaType.test(contentType?.trim() ?? '')) {
    return 'invalid_media_type';
  }

  if (
    response.contentEncoding.length > 1 ||
    (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity')
  ) {
    return 'invalid_encoding';
  }

  return null;
}

function observeRejection<T>(promise: Promise<T>): Promise<T> {
  // An authorizer may abandon the promise, even after initiating the request.
  void promise.catch(() => undefined);
  return promise;
}

function concatenateChunks(chunks: readonly Uint8Array[], sizeBytes: number): Uint8Array {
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
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599) {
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
      return observeRejection(Promise.reject(new Error('HTTP dispatch is no longer authorized')));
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
        error instanceof Error ? error : new Error('HTTPS dispatch failed', { cause: error });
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

    if (!Number.isFinite(input.deadlineMs) || input.deadlineMs > Number.MAX_SAFE_INTEGER) {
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

      return { kind: 'failed', reason, bytesRead, response: exchange.responseMetadata };
    };

    try {
      const url = parseTarget(input.request, input.attemptId);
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

      const resolvedAddresses = await deadline.waitFor(deps.lookup(url.hostname, deadline.signal));
      const interruptionAfterLookup = deadline.checkInterruption();
      if (interruptionAfterLookup) {
        return fail(interruptionAfterLookup);
      }

      // Reject the entire lookup result if any address is prohibited, then pin one address.
      const pinnedAddress = resolvedAddresses[0];
      if (pinnedAddress === undefined || !resolvedAddresses.every(isPublicAddress)) {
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
        decision = await deadline.waitFor(admission.finally(dispatchAdmission.close));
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
      if (isSuccessStatus) {
        const invalidHeaders = checkJsonHeaders(dispatchedResponse);
        if (invalidHeaders) {
          return fail(invalidHeaders);
        }
      }

      const declaredLength = getDeclaredLength(dispatchedResponse.contentLength);
      if (declaredLength !== null && declaredLength > input.maxBodyBytes) {
        return fail('body_limit');
      }

      const bodyChunks: Uint8Array[] = [];
      while (bytesRead < input.maxBodyBytes && !bodyReader.isExhausted()) {
        const interruptionBeforeRead = deadline.checkInterruption();
        if (interruptionBeforeRead) {
          return fail(interruptionBeforeRead);
        }

        const remainingBytes = input.maxBodyBytes - bytesRead;
        const chunk = await deadline.waitFor(bodyReader.read(remainingBytes, deadline.signal));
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

function createNodeBodyReader(message: IncomingMessage): DispatchBodyReader {
  let isClosed = false;

  const isExhausted = () => {
    // Node can finish parsing the message while entity bytes are still buffered.
    return (
      message.complete &&
      message.readableLength === 0 &&
      !message.readableAborted &&
      !message.errored
    );
  };

  // An error can arrive between reads, while admission is still pending or during close.
  message.on('error', () => undefined);

  return {
    isExhausted,
    close() {
      if (isClosed) {
        return;
      }

      isClosed = true;
      message.destroy();
    },

    read(maxBytes, signal) {
      return new Promise((resolve, reject) => {
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
          reject(new Error('A positive HTTP read size is required'));
          return;
        }

        const removeReadListeners = () => {
          message.off('readable', settleRead);
          message.off('end', settleRead);
          message.off('close', settleRead);
          message.off('error', settleRead);
          signal.removeEventListener('abort', settleRead);
        };

        const settleRead = () => {
          // Deliver buffered bytes before reporting an incomplete stream.
          if (!isClosed && !signal.aborted && message.readableLength > 0) {
            const bytesToRead = Math.min(maxBytes, message.readableLength);
            const chunk: unknown = message.read(bytesToRead);
            if (chunk instanceof Uint8Array) {
              removeReadListeners();
              resolve(chunk);
              return;
            }
          }

          if (!isClosed && !signal.aborted && isExhausted()) {
            removeReadListeners();
            resolve(null);
            return;
          }

          if (isClosed || signal.aborted || message.destroyed || message.errored) {
            removeReadListeners();
            reject(new Error('HTTP response ended before complete framing'));
          }
        };

        message.on('readable', settleRead);
        message.once('end', settleRead);
        message.once('close', settleRead);
        message.once('error', settleRead);
        signal.addEventListener('abort', settleRead, { once: true });
        settleRead();
      });
    },
  };
}

export function createNodeHttpsDispatch(options?: { ca?: string }): HttpsDispatch {
  const ca = options?.ca;

  return ({ url, address, serverName, headers, signal }) => {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();

      const family = isIP(address);
      if (family === 0 || address.includes('%')) {
        throw new Error('A pinned IP address is required');
      }

      const target = parseHttpsUrl(url);
      if (target?.hostname !== serverName) {
        throw new Error('Invalid HTTPS server identity');
      }

      const handleResponse = (message: IncomingMessage) => {
        const body = createNodeBodyReader(message);
        const status = message.statusCode;
        if (status === undefined) {
          body.close();
          reject(new Error('Missing HTTP response status'));
          return;
        }

        // Preserve repeated values for the HTTP policy checks.
        const distinctHeaders = message.headersDistinct;
        resolve({
          status,
          retryAfter: distinctHeaders['retry-after'] ?? [],
          contentType: distinctHeaders['content-type'] ?? [],
          contentEncoding: distinctHeaders['content-encoding'] ?? [],
          contentLength: distinctHeaders['content-length'] ?? [],
          body,
        });
      };

      const request = httpsRequest(
        target,
        {
          method: 'GET',
          // A per-request agent avoids connection reuse and the global proxy configuration.
          agent: false,
          // An explicit family disables Node's automatic alternate address selection.
          family,
          lookup: (_hostname, _options, callback) => {
            callback(null, address, family);
          },
          servername: serverName,
          rejectUnauthorized: true,
          ...(ca === undefined ? {} : { ca }),
          headers: { ...headers, host: target.host },
          signal,
        },
        handleResponse,
      );

      request.on('error', reject);
      request.once('close', () => {
        reject(new Error('HTTPS request closed before response headers'));
      });
      request.once('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new Error('Unexpected HTTPS protocol upgrade'));
      });

      request.end();
    });
  };
}
