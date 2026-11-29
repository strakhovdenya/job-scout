import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createHttpAttempt,
  createNodeHttpsDispatch,
  type AttemptInput,
  type DispatchResponse,
  type HttpAttemptDeps,
} from './http.ts';

const HOSTNAME = 'transport.example';
const URL_TEXT = `https://${HOSTNAME}/jobs`;
const PUBLIC_ADDRESS = '8.8.8.8';
const HEADERS_AT = '2026-11-29T10:00:00.000Z';

function emptyResponse(overrides: Partial<Omit<DispatchResponse, 'body'>> = {}) {
  return {
    status: 200,
    retryAfter: [],
    contentType: ['application/json'],
    contentEncoding: [],
    contentLength: [],
    body: {
      read: vi.fn<DispatchResponse['body']['read']>().mockResolvedValue(null),
      isExhausted: () => true,
      close: vi.fn(),
    },
    ...overrides,
  } satisfies DispatchResponse;
}

function harness() {
  const controller = new AbortController();
  const input: AttemptInput = {
    request: { source: 'jobicy', phase: 'feed', url: URL_TEXT },
    attemptId: {
      runId: '5ca1ab1e-30e5-4cc2-b356-00e3f07fd314',
      source: 'jobicy',
      phase: 'feed',
      requestOrdinal: Number.MAX_SAFE_INTEGER,
      attemptNumber: 1,
    },
    deadlineMs: 150.25,
    maxBodyBytes: 40,
    signal: controller.signal,
    authorizeAndStart: async (start) => ({ started: true, response: await start() }),
  };
  const lookup = vi.fn<HttpAttemptDeps['lookup']>().mockResolvedValue([PUBLIC_ADDRESS]);
  const dispatch = vi.fn<HttpAttemptDeps['dispatch']>().mockResolvedValue(emptyResponse());
  const timer = Promise.withResolvers<() => void>();
  const clearTimer = vi.fn();
  const attempt = createHttpAttempt({
    isAllowedTarget: () => true,
    lookup,
    dispatch,
    elapsedMs: () => 50.25,
    now: () => HEADERS_AT,
    scheduleTimeout: (_delayMs, callback) => {
      timer.resolve(callback);
      return clearTimer;
    },
  });
  return { attempt, input, lookup, dispatch, controller, timer, clearTimer };
}

describe('outbound address validation', () => {
  it.each([
    '0.0.0.0',
    '100.64.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.88.99.2',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::ffff:c0a8:1',
    '64:ff9b::100',
    '100::1',
    '2001:2::1',
    '2001:db8::1',
    '2002::1',
    '3fff::1',
    'fec0::1',
    'ff02::1',
    '2606:4700::1111%fixture',
    'invalid-address',
  ])('refuses a resolution containing %s before authorization', async (address) => {
    const h = harness();
    const authorizeAndStart = vi.fn(h.input.authorizeAndStart);
    h.lookup.mockResolvedValueOnce([PUBLIC_ADDRESS, address]);
    await expect(h.attempt({ ...h.input, authorizeAndStart })).resolves.toMatchObject({
      kind: 'not_dispatched',
      reason: 'address_blocked',
      bytesRead: 0,
      response: null,
    });
    expect(authorizeAndStart).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('rejects an empty lookup result', async () => {
    const h = harness();
    h.lookup.mockResolvedValueOnce([]);
    await expect(h.attempt(h.input)).resolves.toMatchObject({
      kind: 'not_dispatched',
      reason: 'address_blocked',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('permits a public IPv6 address and initiates exactly once', async () => {
    const h = harness();
    const address = '2606:4700:4700::1111';
    h.lookup.mockResolvedValueOnce([address]);
    await expect(h.attempt(h.input)).resolves.toMatchObject({ kind: 'json_body' });
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ address }));
  });
});

describe('attempt input and response boundaries', () => {
  it.each([`${URL_TEXT}#`, `https://@${HOSTNAME}/jobs`, ` ${URL_TEXT}`, 'https://127.0.0.1/jobs'])(
    'refuses a nonconforming target before lookup (%s)',
    async (url) => {
      const h = harness();
      const request = { ...h.input.request, url };
      await expect(h.attempt({ ...h.input, request })).resolves.toMatchObject({
        kind: 'not_dispatched',
        reason: 'invalid_target',
      });
      expect(h.lookup).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'refuses invalid byte allowance %s before lookup',
    async (maxBodyBytes) => {
      const h = harness();
      await expect(h.attempt({ ...h.input, maxBodyBytes })).resolves.toMatchObject({
        kind: 'not_dispatched',
        reason: 'body_limit',
      });
      expect(h.lookup).not.toHaveBeenCalled();
    },
  );

  it.each([Infinity, -Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'refuses invalid deadline %s before lookup',
    async (deadlineMs) => {
      const h = harness();
      await expect(h.attempt({ ...h.input, deadlineMs })).resolves.toMatchObject({
        kind: 'not_dispatched',
        reason: 'invalid_target',
      });
      expect(h.lookup).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'refuses invalid status member count %s before lookup',
    async (statusMemberCount) => {
      const h = harness();
      await expect(
        h.attempt({
          ...h.input,
          attemptId: { ...h.input.attemptId, phase: 'status' },
          request: { ...h.input.request, phase: 'status', statusMemberCount },
        }),
      ).resolves.toMatchObject({ kind: 'not_dispatched', reason: 'invalid_target' });
      expect(h.lookup).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ contentType: ['application/json', 'text/plain'] }, 'invalid_media_type'],
    [{ contentType: ['application/json; charset=UTF-8, text/plain'] }, 'invalid_media_type'],
    [{ contentEncoding: ['identity', 'identity'] }, 'invalid_encoding'],
    [{ contentLength: ['0', '0'] }, 'transport'],
    [{ contentLength: ['-1'] }, 'transport'],
    [{ contentLength: ['99999999999999999999999999999'] }, 'body_limit'],
  ] satisfies [Partial<DispatchResponse>, string][])(
    'refuses invalid or oversized response headers %j before reading',
    async (headers, reason) => {
      const h = harness();
      const response = emptyResponse(headers);
      h.dispatch.mockResolvedValueOnce(response);
      await expect(h.attempt(h.input)).resolves.toMatchObject({
        kind: 'failed',
        reason,
        bytesRead: 0,
        response: { status: 200, headersAt: HEADERS_AT },
      });
      expect(response.body.read).not.toHaveBeenCalled();
      expect(response.body.close).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['Invalid Date', null],
    ['Mon, 29 Nov 2026 10:01:00 GMT', null],
    ['Sunday, 29-Nov-26 10:01:00 GMT', '2026-11-29T10:01:00.000Z'],
    ['Sun Nov 29 10:01:00 2026', '2026-11-29T10:01:00.000Z'],
  ])('interprets Retry-After %s without losing received metadata', async (value, at) => {
    const h = harness();
    h.dispatch.mockResolvedValueOnce(emptyResponse({ status: 503, retryAfter: [value] }));
    await expect(h.attempt(h.input)).resolves.toEqual({
      kind: 'http_error',
      bytesRead: 0,
      response: { status: 503, headersAt: HEADERS_AT, retryAfter: at && { kind: 'http_date', at } },
    });
  });
});

describe('cancellation during the TLS handshake', () => {
  it.each(['cancelled', 'timeout'] as const)('releases the pinned socket on %s', async (reason) => {
    const connected = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.once('close', () => {
        closed.resolve(undefined);
      });
      socket.resume();
      connected.resolve(undefined);
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port');
    onTestFinished(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });

    const h = harness();
    const dispatch = createNodeHttpsDispatch();
    h.dispatch.mockImplementationOnce((input) => {
      const target = new URL(input.url);
      target.port = String(address.port);
      return dispatch({ ...input, url: target.href, address: '127.0.0.1' });
    });
    const result = h.attempt(h.input);
    await Promise.race([
      connected.promise,
      result.then((outcome) => {
        throw new Error(`Attempt settled before the TLS connection: ${outcome.kind}`);
      }),
    ]);
    if (reason === 'cancelled') h.controller.abort();
    else (await h.timer.promise)();

    await expect(result).resolves.toEqual({ kind: 'failed', reason, response: null, bytesRead: 0 });
    await closed.promise;
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.clearTimer).toHaveBeenCalledTimes(1);
  });
});
