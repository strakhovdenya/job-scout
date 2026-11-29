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
  if (family === 4) return !blockedIpv4.check(address);
  return (
    family === 6 &&
    !address.includes('%') &&
    globalIpv6.check(address, 'ipv6') &&
    !blockedIpv6.check(address, 'ipv6')
  );
}

function parseHttpsUrl(rawUrl: string): URL | null {
  const authority = /^https:\/\/([^/?#]+)/i.exec(rawUrl)?.[1];
  if (!authority || authority.includes('@') || /[\s\\#]/.test(rawUrl)) return null;

  const url = URL.parse(rawUrl);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hostname.startsWith('[') ||
    isIP(url.hostname) !== 0
  ) {
    return null;
  }
  return url;
}

function parseTarget(request: unknown, attemptId: AttemptId): URL | null {
  const identity = attemptIdSchema.safeParse(attemptId);
  if (
    !identity.success ||
    typeof request !== 'object' ||
    request === null ||
    !('source' in request) ||
    identity.data.source !== request.source ||
    !('phase' in request) ||
    identity.data.phase !== request.phase ||
    (request.phase === 'status' &&
      (!('statusMemberCount' in request) ||
        typeof request.statusMemberCount !== 'number' ||
        !Number.isSafeInteger(request.statusMemberCount) ||
        request.statusMemberCount < 1)) ||
    !('url' in request) ||
    typeof request.url !== 'string'
  ) {
    return null;
  }
  const url = parseHttpsUrl(request.url);
  return url?.port === '' ? url : null;
}

function parseHttpDate(value: string, headersAt: string): string | null {
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return date.toISOString();

  // Convert the two obsolete HTTP date formats to IMF-fixdate before checking the calendar.
  const asctime = /^(\w{3}) (\w{3}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  const rfc850 = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  let canonical: string;
  if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    canonical = `${weekday}, ${day?.padStart(2).replace(' ', '0')} ${month} ${year} ${time} GMT`;
  } else if (rfc850) {
    const [, weekday, day, month, yearSuffix, time] = rfc850;
    const cutoff = new Date(headersAt);
    if (!Number.isFinite(cutoff.getTime())) return null;
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    const cutoffYear = cutoff.getUTCFullYear();
    let year = Math.floor(cutoffYear / 100) * 100 + Number(yearSuffix);
    if (Date.parse(`${day} ${month} ${year} ${time} GMT`) > cutoff.getTime()) year -= 100;
    canonical = `${weekday?.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
    const parsed = new Date(canonical);
    if (!Number.isFinite(parsed.getTime())) return null;
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    if (weekdays[parsed.getUTCDay()] !== weekday) return null;
  } else {
    return null;
  }
  const parsed = new Date(canonical);
  return Number.isFinite(parsed.getTime()) && parsed.toUTCString() === canonical
    ? parsed.toISOString()
    : null;
}

function parseRetryAfter(
  values: readonly string[],
  headersAt: string,
): AttemptResponse['retryAfter'] {
  const value = values.length === 1 ? values[0]?.trim() : undefined;
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? { kind: 'delay_seconds', seconds } : null;
  }
  const at = parseHttpDate(value, headersAt);
  return at === null ? null : { kind: 'http_date', at };
}

function notDispatched(reason: AttemptFailure): AttemptResult {
  return { kind: 'not_dispatched', reason, bytesRead: 0, response: null };
}

function createAttemptDeadline(deps: HttpAttemptDeps, input: AttemptInput) {
  const controller = new AbortController();
  let reason: 'cancelled' | 'timeout' | undefined;
  const stop = (failure: 'cancelled' | 'timeout') => {
    if (reason !== undefined) return;
    reason = failure;
    controller.abort();
  };
  const cancel = () => {
    stop('cancelled');
  };
  const remainingMs = () => input.deadlineMs - deps.elapsedMs();
  const failure = () => {
    if (input.signal.aborted) stop('cancelled');
    else if (remainingMs() <= 0) stop('timeout');
    return reason;
  };
  const signal = controller.signal;
  const wait = <T>(operation: Promise<T>): Promise<T> => {
    const { promise: interrupted, reject } = Promise.withResolvers<never>();
    const rejectIfAborted = () => {
      reject(new Error('HTTP attempt interrupted'));
    };
    signal.addEventListener('abort', rejectIfAborted, { once: true });
    if (signal.aborted) rejectIfAborted();
    return Promise.race([operation, interrupted]).finally(() => {
      signal.removeEventListener('abort', rejectIfAborted);
    });
  };
  return {
    signal,
    failure,
    wait,
    arm() {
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
  if (values.length === 0) return null;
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

function concatenateChunks(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

export function createHttpAttempt(
  deps: HttpAttemptDeps,
): (input: AttemptInput) => Promise<AttemptResult> {
  return async (provided) => {
    const input = { ...provided };
    if (input.signal.aborted) return notDispatched('cancelled');
    if (!Number.isFinite(input.deadlineMs) || input.deadlineMs > Number.MAX_SAFE_INTEGER) {
      return notDispatched('invalid_target');
    }
    if (!Number.isSafeInteger(input.maxBodyBytes) || input.maxBodyBytes <= 0) {
      return notDispatched('body_limit');
    }

    const deadline = createAttemptDeadline(deps, input);
    const initialFailure = deadline.failure();
    if (initialFailure) return notDispatched(initialFailure);

    const exchange: {
      started: boolean;
      active: boolean;
      reader: DispatchBodyReader | null;
      response: AttemptResponse | null;
      dispatched: DispatchResponse | null;
    } = { started: false, active: true, reader: null, response: null, dispatched: null };
    let bytesRead = 0;
    let clearTimeout: (() => void) | undefined;
    const fail = (reason: AttemptFailure): AttemptResult =>
      exchange.started
        ? { kind: 'failed', reason, bytesRead, response: exchange.response }
        : notDispatched(reason);

    try {
      const url = parseTarget(input.request, input.attemptId);
      if (url === null) return fail('invalid_target');
      const { source, phase } = input.request;
      if (!deps.isAllowedTarget({ source, phase, url: new URL(url) })) {
        return fail('invalid_target');
      }
      const beforeLookup = deadline.failure();
      if (beforeLookup) return fail(beforeLookup);
      clearTimeout = deadline.arm();
      const afterTimer = deadline.failure();
      if (afterTimer) return fail(afterTimer);

      const addresses = await deadline.wait(deps.lookup(url.hostname, deadline.signal));
      const afterLookup = deadline.failure();
      if (afterLookup) return fail(afterLookup);
      const address = addresses[0];
      if (address === undefined || !addresses.every(isPublicAddress)) {
        return fail('address_blocked');
      }

      let admissionOpen = true;
      const start = (): Promise<DispatchResponse> => {
        if (!admissionOpen || exchange.started || deadline.failure()) {
          return observeRejection(
            Promise.reject(new Error('HTTP dispatch is no longer authorized')),
          );
        }
        exchange.started = true;
        try {
          const delivery = deps
            .dispatch({
              url: url.href,
              serverName: url.hostname,
              address,
              headers: REQUEST_HEADERS,
              signal: deadline.signal,
            })
            .then((response) => {
              if (!exchange.active) {
                response.body.close();
                throw new Error('HTTP response arrived after attempt completion');
              }
              exchange.reader = response.body;
              const headersAt = deps.now();
              if (
                !Number.isInteger(response.status) ||
                response.status < 200 ||
                response.status > 599
              ) {
                throw new Error('Invalid HTTP response status');
              }
              exchange.response = {
                status: response.status,
                headersAt,
                retryAfter: parseRetryAfter(response.retryAfter, headersAt),
              };
              exchange.dispatched = response;
              return response;
            });
          return observeRejection(delivery);
        } catch (error) {
          const failure =
            error instanceof Error ? error : new Error('HTTPS dispatch failed', { cause: error });
          return observeRejection(Promise.reject(failure));
        }
      };

      let decision: Awaited<ReturnType<AuthorizeDispatch>>;
      try {
        const beforeAdmission = deadline.failure();
        if (beforeAdmission) return fail(beforeAdmission);
        const admission = input.authorizeAndStart(start).finally(() => {
          admissionOpen = false;
        });
        decision = await deadline.wait(admission);
      } finally {
        admissionOpen = false;
      }
      const afterAdmission = deadline.failure();
      if (afterAdmission) return fail(afterAdmission);
      if (!decision.started) {
        const refusal = attemptFailureSchema.safeParse(decision.reason);
        return fail(refusal.success ? refusal.data : 'admission_refused');
      }

      const { dispatched, reader, response } = exchange;
      if (
        dispatched === null ||
        decision.response !== dispatched ||
        reader === null ||
        response === null
      ) {
        return fail('admission_refused');
      }
      if (response.status >= 300 && response.status < 400) return fail('redirect');
      const isJson = response.status < 300;
      if (isJson) {
        const invalidHeaders = checkJsonHeaders(dispatched);
        if (invalidHeaders) return fail(invalidHeaders);
      }
      const declaredLength = getDeclaredLength(dispatched.contentLength);
      if (declaredLength !== null && declaredLength > input.maxBodyBytes) return fail('body_limit');

      const chunks: Uint8Array[] = [];
      while (bytesRead < input.maxBodyBytes && !reader.isExhausted()) {
        const beforeRead = deadline.failure();
        if (beforeRead) return fail(beforeRead);
        const remainingBytes = input.maxBodyBytes - bytesRead;
        const chunk = await deadline.wait(reader.read(remainingBytes, deadline.signal));
        if (chunk === null) break;
        if (chunk.length === 0 || chunk.length > remainingBytes) return fail('transport');
        bytesRead += chunk.length;
        if (isJson) chunks.push(chunk);
      }

      const afterRead = deadline.failure();
      if (afterRead) return fail(afterRead);
      if (!reader.isExhausted())
        return fail(bytesRead === input.maxBodyBytes ? 'body_limit' : 'transport');
      if (declaredLength !== null && bytesRead !== declaredLength) return fail('transport');
      if (!isJson) return { kind: 'http_error', response, bytesRead };
      return { kind: 'json_body', response, bytesRead, body: concatenateChunks(chunks, bytesRead) };
    } catch {
      return fail(deadline.failure() ?? 'transport');
    } finally {
      exchange.active = false;
      deadline.dispose();
      clearTimeout?.();
      exchange.reader?.close();
    }
  };
}

function createNodeBodyReader(message: IncomingMessage): DispatchBodyReader {
  let closed = false;
  const isExhausted = () =>
    message.complete &&
    message.readableLength === 0 &&
    !message.readableAborted &&
    !message.errored;

  // An error can arrive between reads, while admission is still pending or during close.
  message.on('error', () => undefined);
  return {
    isExhausted,
    close() {
      if (closed) return;
      closed = true;
      message.destroy();
    },
    read(maxBytes, signal) {
      return new Promise((resolve, reject) => {
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
          reject(new Error('A positive HTTP read size is required'));
          return;
        }
        const cleanup = () => {
          message.off('readable', read);
          message.off('end', read);
          message.off('close', read);
          message.off('error', read);
          signal.removeEventListener('abort', read);
        };
        const read = () => {
          if (!closed && !signal.aborted && message.readableLength > 0) {
            const chunk: unknown = message.read(Math.min(maxBytes, message.readableLength));
            if (chunk instanceof Uint8Array) {
              cleanup();
              resolve(chunk);
              return;
            }
          }
          if (!closed && !signal.aborted && isExhausted()) {
            cleanup();
            resolve(null);
          } else if (closed || signal.aborted || message.destroyed || message.errored) {
            cleanup();
            reject(new Error('HTTP response ended before complete framing'));
          }
        };
        message.on('readable', read);
        message.once('end', read);
        message.once('close', read);
        message.once('error', read);
        signal.addEventListener('abort', read, { once: true });
        read();
      });
    },
  };
}

export function createNodeHttpsDispatch(options?: { ca?: string }): HttpsDispatch {
  const ca = options?.ca;
  return ({ url, address, serverName, headers, signal }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const family = isIP(address);
      if (family === 0 || address.includes('%')) throw new Error('A pinned IP address is required');
      const target = parseHttpsUrl(url);
      if (target?.hostname !== serverName) {
        throw new Error('Invalid HTTPS server identity');
      }
      const request = httpsRequest(
        target,
        {
          method: 'GET',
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
        (message) => {
          const body = createNodeBodyReader(message);
          const status = message.statusCode;
          if (status === undefined) {
            body.close();
            reject(new Error('Missing HTTP response status'));
            return;
          }
          const distinct = message.headersDistinct;
          resolve({
            status,
            retryAfter: distinct['retry-after'] ?? [],
            contentType: distinct['content-type'] ?? [],
            contentEncoding: distinct['content-encoding'] ?? [],
            contentLength: distinct['content-length'] ?? [],
            body,
          });
        },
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
}
