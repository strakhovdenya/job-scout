import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  createHttpAttempt,
  type AttemptInput,
  type AuthorizeDispatch,
  type DispatchResponse,
  type HttpAttemptDeps,
  type HttpsDispatch,
} from './http.ts';

const URL_TEXT = 'https://feed.example/jobs?page=1';
const ADDRESS = '8.8.8.8'; // Injected lookup result. The dispatch double never dials it.
const HEADERS_AT = '2026-11-29T10:00:00.000Z';
const DEADLINE_MS = 150;
const BODY = Buffer.from('{"city":"Zürich"}');

const authorize: AuthorizeDispatch = async (start) => ({ started: true, response: await start() });

function makeResponse(
  chunks: Uint8Array[] = [BODY],
  headers: Partial<Omit<DispatchResponse, 'body'>> = {},
) {
  const unread = [...chunks];
  const body = {
    read: vi.fn<DispatchResponse['body']['read']>((maxBytes) => {
      const chunk = unread.shift();
      if (chunk === undefined) return Promise.resolve(null);
      if (chunk.length > maxBytes) unread.unshift(chunk.subarray(maxBytes));
      return Promise.resolve(chunk.subarray(0, maxBytes));
    }),
    isExhausted: vi.fn(() => unread.length === 0),
    close: vi.fn(),
  };
  return {
    status: 200,
    retryAfter: [],
    contentType: ['application/json'],
    contentEncoding: [],
    contentLength: [],
    body,
    ...headers,
  } satisfies DispatchResponse;
}

function harness() {
  let elapsedMs = 100;
  let onTimeout: (() => void) | undefined;
  const controller = new AbortController();
  const dispatch = vi.fn<HttpsDispatch>().mockResolvedValue(makeResponse());
  const lookup = vi.fn<HttpAttemptDeps['lookup']>().mockResolvedValue([ADDRESS]);
  const isAllowedTarget = vi.fn<HttpAttemptDeps['isAllowedTarget']>(
    ({ source, phase, url }) => source === 'jobicy' && phase === 'feed' && url.href === URL_TEXT,
  );
  const scheduleTimeout = vi.fn<HttpAttemptDeps['scheduleTimeout']>((_delayMs, callback) => {
    onTimeout = callback;
    return () => {
      onTimeout = undefined;
    };
  });
  const attempt = createHttpAttempt({
    isAllowedTarget,
    lookup,
    dispatch,
    elapsedMs: () => elapsedMs,
    now: () => HEADERS_AT,
    scheduleTimeout,
  });
  const input: AttemptInput = {
    request: { source: 'jobicy', phase: 'feed', url: URL_TEXT },
    attemptId: {
      runId: '5ca1ab1e-30e5-4cc2-b356-00e3f07fd314',
      source: 'jobicy',
      phase: 'feed',
      requestOrdinal: 0,
      attemptNumber: 1,
    },
    deadlineMs: DEADLINE_MS,
    maxBodyBytes: 40,
    signal: controller.signal,
    authorizeAndStart: authorize,
  };

  return {
    input,
    lookup,
    dispatch,
    isAllowedTarget,
    scheduleTimeout,
    run: (overrides: Partial<AttemptInput> = {}) => attempt({ ...input, ...overrides }),
    expireClock: () => {
      elapsedMs = DEADLINE_MS;
    },
    timeout: () => {
      elapsedMs = DEADLINE_MS;
      if (onTimeout === undefined) throw new Error('Attempt did not install a timeout');
      onTimeout();
    },
    cancel: () => {
      controller.abort();
    },
  };
}

function unsent(reason: string) {
  return { kind: 'not_dispatched', reason, bytesRead: 0, response: null };
}

function failed(reason: string) {
  return { kind: 'failed', reason, bytesRead: 0, response: null };
}

async function reach<T>(
  barrier: Promise<T>,
  result: ReturnType<ReturnType<typeof createHttpAttempt>>,
) {
  return Promise.race([
    barrier,
    result.then((outcome) => {
      throw new Error(`Attempt settled before the barrier: ${outcome.kind}`);
    }),
  ]);
}

describe('bounded HTTP attempt', () => {
  it('authorizes only once after DNS and refuses a changed gate', async () => {
    const h = harness();
    const lookupEntered = Promise.withResolvers<undefined>();
    const addresses = Promise.withResolvers<readonly string[]>();
    h.lookup.mockImplementationOnce(() => {
      lookupEntered.resolve(undefined);
      return addresses.promise;
    });
    let gateOpen = true;
    const admission = vi.fn<AuthorizeDispatch>((start) =>
      gateOpen
        ? authorize(start)
        : Promise.resolve({ started: false, reason: 'admission_refused' }),
    );
    const result = h.run({ authorizeAndStart: admission });
    await reach(lookupEntered.promise, result);
    expect(h.lookup.mock.calls[0]?.[0]).toBe('feed.example');
    expect(h.isAllowedTarget).toHaveBeenCalledWith({
      source: 'jobicy',
      phase: 'feed',
      url: new URL(URL_TEXT),
    });
    expect(admission).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    gateOpen = false;
    addresses.resolve([ADDRESS]);
    await expect(result).resolves.toEqual(unsent('admission_refused'));
    expect(admission).toHaveBeenCalledTimes(1);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('starts synchronously once after DNS and pins a single vetted address', async () => {
    const h = harness();
    const headers = Promise.withResolvers<DispatchResponse>();
    const crossedStart = Promise.withResolvers<number>();
    h.lookup.mockResolvedValueOnce([ADDRESS, '1.1.1.1']);
    h.dispatch.mockReturnValueOnce(headers.promise);
    const admission = vi.fn<AuthorizeDispatch>(async (start) => {
      const response = start();
      crossedStart.resolve(h.dispatch.mock.calls.length);
      void Promise.resolve()
        .then(start)
        .catch(() => undefined);
      return { started: true, response: await response };
    });
    const result = h.run({ authorizeAndStart: admission });
    expect(await reach(crossedStart.promise, result)).toBe(1);
    headers.resolve(makeResponse());
    await expect(result).resolves.toMatchObject({ kind: 'json_body', bytesRead: BODY.length });
    expect(h.lookup).toHaveBeenCalledTimes(1);
    expect(admission).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const call = h.dispatch.mock.calls[0]?.[0];
    expect(call).toMatchObject({ url: URL_TEXT, serverName: 'feed.example' });
    expect([ADDRESS, '1.1.1.1']).toContain(call?.address);
    const headersByName = new Headers(call?.headers);
    expect(headersByName.get('accept')).toBe('application/json');
    expect(headersByName.get('accept-encoding')).toBe('identity');
    expect(headersByName.get('user-agent')).toMatch(/JobScout/i);
  });

  it.each([
    ['non-HTTPS', 'http://feed.example/jobs?page=1'],
    ['credentials', 'https://user:pass@feed.example/jobs?page=1'],
    ['fragment', `${URL_TEXT}#hidden`],
    ['unexpected port', 'https://feed.example:444/jobs?page=1'],
    ['IPv4 literal', 'https://8.8.8.8/jobs?page=1'],
    ['IPv6 literal', 'https://[2606:4700:4700::1111]/jobs?page=1'],
    ['unparseable URL', 'not a URL'],
  ])('rejects a target with %s before DNS even if the policy allows it', async (_name, url) => {
    const h = harness();
    h.isAllowedTarget.mockReturnValue(true);
    const authorizeAndStart = vi.fn(authorize);
    const request = { ...h.input.request, url };
    await expect(h.run({ request, authorizeAndStart })).resolves.toEqual(unsent('invalid_target'));
    expect(h.lookup).not.toHaveBeenCalled();
    expect(authorizeAndStart).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('rejects a valid URL that the injected source policy disallows', async () => {
    const h = harness();
    const request = { ...h.input.request, url: 'https://other.example/jobs?page=1' };
    await expect(h.run({ request })).resolves.toEqual(unsent('invalid_target'));
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('authorizes an allowed status request with the matching source and phase', async () => {
    const h = harness();
    const url = 'https://feed.example/status?ids=123';
    h.isAllowedTarget.mockImplementation(
      ({ source, phase, url: target }) =>
        source === 'himalayas' && phase === 'status' && target.href === url,
    );
    await expect(
      h.run({
        request: { source: 'himalayas', phase: 'status', url, statusMemberCount: 1 },
        attemptId: { ...h.input.attemptId, source: 'himalayas', phase: 'status', attemptNumber: 2 },
      }),
    ).resolves.toMatchObject({ kind: 'json_body' });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['source', { source: 'himalayas' }],
    ['phase', { phase: 'status' }],
  ] satisfies [string, Partial<AttemptInput['attemptId']>][])(
    'rejects disagreement in the attempt %s',
    async (_name, mismatch) => {
      const h = harness();
      h.isAllowedTarget.mockReturnValue(true);
      await expect(h.run({ attemptId: { ...h.input.attemptId, ...mismatch } })).resolves.toEqual(
        unsent('invalid_target'),
      );
      expect(h.lookup).not.toHaveBeenCalled();
      expect(h.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['source', 'unknown'],
    ['phase', 'preview'],
  ])('rejects an unsupported runtime %s even if both inputs agree', async (field, value) => {
    const h = harness();
    h.isAllowedTarget.mockReturnValue(true);
    const request = { ...h.input.request };
    const attemptId = { ...h.input.attemptId };
    Object.defineProperty(request, field, { value });
    Object.defineProperty(attemptId, field, { value });
    await expect(h.run({ request, attemptId })).resolves.toEqual(unsent('invalid_target'));
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['private IPv4', '10.1.2.3'],
    ['private local network', '192.168.1.2'],
    ['loopback', '127.0.0.1'],
    ['IPv6 loopback', '::1'],
    ['link-local IPv4', '169.254.8.9'],
    ['link-local IPv6', 'fe80::1'],
    ['unique-local IPv6', 'fd12::1'],
    ['IPv4-mapped private address', '::ffff:192.168.1.2'],
  ])('rejects a DNS answer containing %s alongside a public address', async (_name, blocked) => {
    const h = harness();
    h.lookup.mockResolvedValueOnce([ADDRESS, blocked]);
    const authorizeAndStart = vi.fn(authorize);
    await expect(h.run({ authorizeAndStart })).resolves.toEqual(unsent('address_blocked'));
    expect(authorizeAndStart).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('keeps failed DNS definitely unsent', async () => {
    const h = harness();
    h.lookup.mockRejectedValueOnce(new Error('synthetic DNS failure'));
    const authorizeAndStart = vi.fn(authorize);
    await expect(h.run({ authorizeAndStart })).resolves.toMatchObject({
      kind: 'not_dispatched',
      bytesRead: 0,
      response: null,
    });
    expect(authorizeAndStart).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'timeout'] as const)('stops a %s attempt before DNS', async (reason) => {
    const h = harness();
    if (reason === 'cancelled') h.cancel();
    else h.expireClock();
    await expect(h.run()).resolves.toEqual(unsent(reason));
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'timeout'] as const)(
    'settles while DNS remains pending on %s',
    async (reason) => {
      const h = harness();
      const entered = Promise.withResolvers<AbortSignal>();
      const addresses = Promise.withResolvers<readonly string[]>();
      h.lookup.mockImplementation((_host, signal) => {
        entered.resolve(signal);
        return addresses.promise;
      });
      const authorizeAndStart = vi.fn(authorize);
      const result = h.run({ authorizeAndStart });
      const observedSignal = await reach(entered.promise, result);
      if (reason === 'cancelled') h.cancel();
      else h.timeout();
      await expect(result).resolves.toEqual(unsent(reason));
      expect(observedSignal.aborted).toBe(true);
      addresses.resolve([ADDRESS]);
      await setImmediate();
      expect(authorizeAndStart).not.toHaveBeenCalled();
      expect(h.dispatch).not.toHaveBeenCalled();
    },
  );

  it('checks the deadline when DNS returns before its timeout callback runs', async () => {
    const h = harness();
    h.lookup.mockImplementation(() => {
      h.expireClock();
      return Promise.resolve([ADDRESS]);
    });
    const authorizeAndStart = vi.fn(authorize);
    await expect(h.run({ authorizeAndStart })).resolves.toEqual(unsent('timeout'));
    expect(authorizeAndStart).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'timeout'] as const)(
    'settles while authorization remains pending on %s and disarms a retained start',
    async (reason) => {
      const h = harness();
      const entered = Promise.withResolvers<Parameters<AuthorizeDispatch>[0]>();
      const held = Promise.withResolvers<Awaited<ReturnType<AuthorizeDispatch>>>();
      const result = h.run({
        authorizeAndStart: (start) => {
          entered.resolve(start);
          return held.promise;
        },
      });
      const lateStart = await reach(entered.promise, result);
      if (reason === 'cancelled') h.cancel();
      else {
        expect(h.scheduleTimeout.mock.calls[0]?.[0]).toBe(50);
        h.timeout();
      }
      await expect(result).resolves.toEqual(unsent(reason));
      await Promise.resolve()
        .then(lateStart)
        .catch(() => undefined);
      held.resolve({ started: false, reason: 'admission_refused' });
      await setImmediate();
      expect(h.dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(['cancelled', 'timeout'] as const)(
    'rechecks %s synchronously inside start after admission has entered',
    async (reason) => {
      const h = harness();
      const result = h.run({
        authorizeAndStart: (start) => {
          if (reason === 'cancelled') h.cancel();
          else h.expireClock(); // No timeout callback runs before start.
          return authorize(start);
        },
      });
      await expect(result).resolves.toEqual(unsent(reason));
      expect(h.dispatch).not.toHaveBeenCalled();
    },
  );

  it('cannot forge a started response and revokes start on authorization return', async () => {
    const h = harness();
    const retained = Promise.withResolvers<Parameters<AuthorizeDispatch>[0]>();
    const forged = makeResponse();
    const result = await h.run({
      authorizeAndStart: (start) => {
        retained.resolve(start);
        return Promise.resolve({ started: true, response: forged });
      },
    });
    expect(result).toMatchObject({ kind: 'not_dispatched', bytesRead: 0, response: null });
    await Promise.resolve()
      .then(await retained.promise)
      .catch(() => undefined);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(forged.body.read).not.toHaveBeenCalled();
  });

  it('keeps an authorizer throw before start definitely unsent', async () => {
    const h = harness();
    const authorizeAndStart: AuthorizeDispatch = () => {
      throw new Error('synthetic admission failure');
    };
    await expect(h.run({ authorizeAndStart })).resolves.toMatchObject({
      kind: 'not_dispatched',
      bytesRead: 0,
      response: null,
    });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('never uses a substituted response returned after a real start', async () => {
    const h = harness();
    const delivered = makeResponse([], { status: 503 });
    const forged = makeResponse();
    h.dispatch.mockResolvedValueOnce(delivered);
    const authorizeAndStart: AuthorizeDispatch = async (start) => {
      await start();
      return { started: true, response: forged };
    };
    const result = await h.run({ authorizeAndStart });
    expect(['failed', 'http_error']).toContain(result.kind);
    expect(result.response).toEqual({ status: 503, headersAt: HEADERS_AT, retryAfter: null });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(forged.body.read).not.toHaveBeenCalled();
    expect(delivered.body.close).toHaveBeenCalled();
  });

  it('keeps an authorizer throw after headers possibly dispatched and closes the exchange', async () => {
    const h = harness();
    const actual = makeResponse([], { status: 503, retryAfter: ['12'] });
    h.dispatch.mockResolvedValueOnce(actual);
    const authorizeAndStart: AuthorizeDispatch = async (start) => {
      await start();
      throw new Error('synthetic post-start failure');
    };
    await expect(h.run({ authorizeAndStart })).resolves.toMatchObject({
      kind: 'failed',
      bytesRead: 0,
      response: {
        status: 503,
        headersAt: HEADERS_AT,
        retryAfter: { kind: 'delay_seconds', seconds: 12 },
      },
    });
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(actual.body.read).not.toHaveBeenCalled();
    expect(actual.body.close).toHaveBeenCalled();
  });

  it.each(['cancelled', 'timeout'] as const)(
    'settles before late headers on %s and closes the late reader',
    async (reason) => {
      const h = harness();
      const entered = Promise.withResolvers<AbortSignal>();
      const headers = Promise.withResolvers<DispatchResponse>();
      h.dispatch.mockImplementation(({ signal }) => {
        entered.resolve(signal);
        return headers.promise;
      });
      const result = h.run();
      const exchangeSignal = await reach(entered.promise, result);
      if (reason === 'cancelled') h.cancel();
      else h.timeout();
      await expect(result).resolves.toEqual(failed(reason));
      expect(exchangeSignal.aborted).toBe(true);
      const late = makeResponse();
      headers.resolve(late);
      await setImmediate();
      expect(late.body.close).toHaveBeenCalled();
      expect(late.body.read).not.toHaveBeenCalled();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['cancelled', 'timeout'] as const)(
    'settles on %s while authorization holds a started response',
    async (reason) => {
      const h = harness();
      const actual = makeResponse([], { status: 503, retryAfter: ['12'] });
      const delivered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      h.dispatch.mockResolvedValueOnce(actual);
      const result = h.run({
        authorizeAndStart: async (start) => {
          const response = await start();
          delivered.resolve(undefined);
          await release.promise;
          return { started: true, response };
        },
      });
      await reach(delivered.promise, result);
      if (reason === 'cancelled') h.cancel();
      else h.timeout();
      await expect(result).resolves.toEqual({
        kind: 'failed',
        reason,
        bytesRead: 0,
        response: {
          status: 503,
          headersAt: HEADERS_AT,
          retryAfter: { kind: 'delay_seconds', seconds: 12 },
        },
      });
      expect(actual.body.close).toHaveBeenCalled();
      release.resolve(undefined);
      await setImmediate();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(actual.body.read).not.toHaveBeenCalled();
    },
  );

  it.each(['cancelled', 'timeout'] as const)(
    'settles during a held body read on %s and preserves metadata',
    async (reason) => {
      const h = harness();
      const actual = makeResponse([], { status: 503, retryAfter: ['12'] });
      const entered = Promise.withResolvers<AbortSignal>();
      const reading = Promise.withResolvers<Uint8Array | null>();
      vi.spyOn(actual.body, 'isExhausted').mockReturnValue(false);
      vi.spyOn(actual.body, 'read')
        .mockResolvedValueOnce(Buffer.from('busy'))
        .mockImplementationOnce((_maxBytes, signal) => {
          entered.resolve(signal);
          return reading.promise;
        });
      h.dispatch.mockResolvedValueOnce(actual);
      const result = h.run();
      const readSignal = await reach(entered.promise, result);
      if (reason === 'cancelled') h.cancel();
      else h.timeout();
      await expect(result).resolves.toEqual({
        kind: 'failed',
        reason,
        bytesRead: 4,
        response: {
          status: 503,
          headersAt: HEADERS_AT,
          retryAfter: { kind: 'delay_seconds', seconds: 12 },
        },
      });
      expect(readSignal.aborted).toBe(true);
      expect(actual.body.close).toHaveBeenCalled();
      reading.resolve(null);
    },
  );

  it('accepts only valid JSON success headers and bounds all response reads', async () => {
    const h = harness();
    const actual = makeResponse([BODY.subarray(0, 6), BODY.subarray(6)], {
      contentType: ['application/json; charset=utf-8'],
      contentEncoding: ['identity'],
      contentLength: [String(BODY.length)],
    });
    h.dispatch.mockResolvedValueOnce(actual);
    const result = await h.run({ maxBodyBytes: BODY.length });
    expect(result).toMatchObject({
      kind: 'json_body',
      bytesRead: BODY.length,
      response: { status: 200, headersAt: HEADERS_AT, retryAfter: null },
    });
    if (result.kind !== 'json_body')
      throw new Error(`Expected JSON bytes, received ${result.kind}`);
    expect([...result.body]).toEqual([...BODY]);
    expectBoundedReads(actual.body.read);
    expect(actual.body.close).toHaveBeenCalled();
  });

  it.each([
    ['missing media type', { contentType: [] }, 'invalid_media_type'],
    ['HTML media type', { contentType: ['text/html'] }, 'invalid_media_type'],
    ['compressed encoding', { contentEncoding: ['gzip'] }, 'invalid_encoding'],
    ['oversized declared length', { contentLength: ['41'] }, 'body_limit'],
  ] satisfies [string, Partial<DispatchResponse>, string][])(
    'rejects %s before consuming entity bytes',
    async (_name, header, reason) => {
      const h = harness();
      const actual = makeResponse([BODY], header);
      h.dispatch.mockResolvedValueOnce(actual);
      await expect(h.run()).resolves.toEqual({
        kind: 'failed',
        reason,
        bytesRead: 0,
        response: { status: 200, headersAt: HEADERS_AT, retryAfter: null },
      });
      expect(actual.body.read).not.toHaveBeenCalled();
      expect(actual.body.close).toHaveBeenCalled();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it('fails at the byte ceiling when the reader cannot prove complete framing', async () => {
    const h = harness();
    const actual = makeResponse([BODY]);
    vi.spyOn(actual.body, 'isExhausted').mockReturnValue(false);
    h.dispatch.mockResolvedValueOnce(actual);
    await expect(h.run({ maxBodyBytes: BODY.length })).resolves.toEqual({
      kind: 'failed',
      reason: 'body_limit',
      bytesRead: BODY.length,
      response: { status: 200, headersAt: HEADERS_AT, retryAfter: null },
    });
    expectBoundedReads(actual.body.read);
    expect(actual.body.close).toHaveBeenCalled();
  });

  it.each([
    ['delay', ['0'], { kind: 'delay_seconds', seconds: 0 }],
    [
      'HTTP date',
      ['Sun, 29 Nov 2026 10:01:00 GMT'],
      { kind: 'http_date', at: '2026-11-29T10:01:00.000Z' },
    ],
    ['duplicate values', ['12', '12'], null],
    ['negative delay', ['-1'], null],
    ['fractional delay', ['1.5'], null],
    ['unsafe delay', ['9007199254740992'], null],
    ['invalid date', ['not a date'], null],
    ['absent hint', [], null],
  ])(
    'accounts for discarded error bytes and parses %s Retry-After',
    async (_name, retryAfter, hint) => {
      const h = harness();
      const actual = makeResponse([Buffer.from('busy')], {
        status: 503,
        contentType: ['text/plain'],
        retryAfter,
      });
      h.dispatch.mockResolvedValueOnce(actual);
      await expect(h.run()).resolves.toEqual({
        kind: 'http_error',
        bytesRead: 4,
        response: { status: 503, headersAt: HEADERS_AT, retryAfter: hint },
      });
      expect(actual.body.close).toHaveBeenCalled();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it('reports transport failure without a retry when the pinned dispatch rejects', async () => {
    const h = harness();
    h.lookup.mockResolvedValueOnce([ADDRESS, '1.1.1.1']);
    h.dispatch.mockRejectedValueOnce(new Error('synthetic transport failure'));
    await expect(h.run()).resolves.toEqual(failed('transport'));
    expect(h.lookup).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });
});

function expectBoundedReads(read: ReturnType<typeof makeResponse>['body']['read']) {
  let remaining = BODY.length;
  for (const [index, [maximum]] of read.mock.calls.entries()) {
    expect(maximum).toBeGreaterThan(0);
    expect(maximum).toBeLessThanOrEqual(remaining);
    const result = read.mock.settledResults[index];
    if (result?.type !== 'fulfilled' || !(result.value instanceof Uint8Array)) {
      throw new Error('Expected a body chunk for a read before the ceiling');
    }
    remaining -= result.value.length;
  }
  expect(remaining).toBe(0);
}
