import { createPrivateKey, X509Certificate } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import dns from 'node:dns';
import { once } from 'node:events';
import {
  ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener,
} from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createHttpAttempt,
  createNodeHttpsDispatch,
  type AttemptInput,
  type AttemptResult,
  type DispatchBodyReader,
  type HttpsDispatch,
} from './http.ts';
import fixture from './test-fixtures/tls/synthetic-tls.json' with { type: 'json' };

const LOOPBACK_ADDRESS = '127.0.0.1';
const FIXTURE_HOSTNAME = 'jobscout-tls.example';
const VALID_FROM = '2020-01-01T00:00:00.000Z';
const VALID_TO = '2099-12-31T23:59:59.000Z';
const HOST_URL = `https://${FIXTURE_HOSTNAME}`;
const HEADERS_AT = '2026-11-29T10:00:00.000Z';
const LATER = '2026-11-29T10:00:12.000Z';
const DEADLINE_MS = 100;
const BODY = Buffer.from('{"jobs":[]}');
const REQUEST_HEADERS = {
  accept: 'application/json',
  'accept-encoding': 'identity',
  'user-agent': 'JobScout test',
};

function syntheticTlsInputs() {
  const ca = new X509Certificate(Buffer.from(fixture.caCertDer, 'base64'));
  const leaf = new X509Certificate(Buffer.from(fixture.serverCertDer, 'base64'));
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  if (now < Date.parse(VALID_FROM) || now > Date.parse(VALID_TO)) {
    throw new Error(
      `TLS fixture requires the system UTC clock to be within ${VALID_FROM} and ${VALID_TO}`,
    );
  }
  for (const certificate of [ca, leaf]) {
    if (
      certificate.validFromDate.toISOString() !== VALID_FROM ||
      certificate.validToDate.toISOString() !== VALID_TO
    ) {
      throw new Error('Synthetic TLS certificate validity does not match the fixture window');
    }
  }
  const key = createPrivateKey({
    key: Buffer.from(fixture.syntheticServerKeyDer, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  if (
    !ca.ca ||
    leaf.ca ||
    !leaf.verify(ca.publicKey) ||
    !leaf.checkPrivateKey(key) ||
    !leaf.checkHost(FIXTURE_HOSTNAME)
  ) {
    throw new Error('Synthetic TLS CA, leaf, hostname, or leaf key failed fixture verification');
  }
  return {
    ca: ca.toString(),
    cert: leaf.toString(),
    key: key.export({ format: 'pem', type: 'pkcs8' }),
  };
}

async function localServer(handle: RequestListener) {
  const { ca, cert, key } = syntheticTlsInputs();
  const connections: { socket: Duplex; closed: Promise<undefined> }[] = [];
  const requests: {
    method: string | undefined;
    target: string | undefined;
    headers: IncomingHttpHeaders;
    serverName: string | false | null | undefined;
    localAddress: string | undefined;
    remoteAddress: string | undefined;
  }[] = [];
  const server = createServer({ cert, key }, (request, response) => {
    const socket = request.socket;
    requests.push({
      method: request.method,
      target: request.url,
      headers: request.headers,
      serverName: socket instanceof TLSSocket ? socket.servername : undefined,
      localAddress: socket.localAddress,
      remoteAddress: socket.remoteAddress,
    });
    handle(request, response);
  });
  server.on('connection', (socket) => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    socket.once('close', () => {
      resolve(undefined);
    });
    connections.push({ socket, closed: promise });
  });

  const listening = once(server, 'listening');
  server.listen(0, LOOPBACK_ADDRESS);
  await listening;
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Synthetic TLS fixture did not bind a TCP port');
  }
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        for (const { socket } of connections) socket.destroy();
      }),
  );
  return {
    ca,
    port: address.port,
    requests,
    connections,
    socketsClosed: () => Promise.all(connections.map(({ closed }) => closed)),
    dnsSpies: preventExternalLookup(),
  };
}

function preventExternalLookup() {
  const lookup = vi.spyOn(dns, 'lookup').mockImplementation(() => {
    throw new Error('Unexpected external DNS in the TLS tests');
  });
  const promisesLookup = vi.spyOn(dns.promises, 'lookup').mockImplementation(() => {
    throw new Error('Unexpected external promise-based DNS in the TLS tests');
  });
  onTestFinished(() => {
    lookup.mockRestore();
    promisesLookup.mockRestore();
  });
  return { lookup, promisesLookup };
}

function attemptAgainst(
  server: Awaited<ReturnType<typeof localServer>>,
  observeBody: (body: DispatchBodyReader) => DispatchBodyReader = (body) => body,
) {
  let elapsedMs = 0;
  let now = HEADERS_AT;
  let onTimeout: (() => void) | undefined;
  const controller = new AbortController();
  const nodeDispatch = createNodeHttpsDispatch({ ca: server.ca });
  const dispatch = vi.fn<HttpsDispatch>(async (input) => {
    // Only this test adapter substitutes the loopback destination. T1a's target guard
    // sees an ordinary HTTPS URL and a synthetic public lookup answer.
    const url = new URL(input.url);
    url.port = String(server.port);
    const response = await nodeDispatch({ ...input, url: url.href, address: LOOPBACK_ADDRESS });
    return { ...response, body: observeBody(response.body) };
  });
  const attempt = createHttpAttempt({
    isAllowedTarget: ({ url }) => url.origin === HOST_URL,
    lookup: () => Promise.resolve(['8.8.8.8']),
    dispatch,
    elapsedMs: () => elapsedMs,
    now: () => now,
    scheduleTimeout: (_delayMs, callback) => {
      onTimeout = callback;
      return () => {
        onTimeout = undefined;
      };
    },
  });
  return {
    dispatch,
    run: (path: string, overrides: Partial<AttemptInput> = {}) =>
      attempt({
        request: { source: 'jobicy', phase: 'feed', url: `${HOST_URL}${path}` },
        attemptId: {
          runId: '5ca1ab1e-30e5-4cc2-b356-00e3f07fd314',
          source: 'jobicy',
          phase: 'feed',
          requestOrdinal: 1,
          attemptNumber: 1,
        },
        deadlineMs: DEADLINE_MS,
        maxBodyBytes: 40,
        signal: controller.signal,
        authorizeAndStart: async (start) => ({ started: true, response: await start() }),
        ...overrides,
      }),
    updateUtcClock: () => {
      now = LATER;
    },
    cancel: () => {
      controller.abort();
    },
    timeout: () => {
      elapsedMs = DEADLINE_MS;
      if (onTimeout === undefined) throw new Error('Attempt did not install a timeout');
      onTimeout();
    },
  };
}

async function reach<T>(barrier: Promise<T>, result: Promise<AttemptResult>) {
  return Promise.race([
    barrier,
    result.then((outcome) => {
      throw new Error(`Attempt settled before the TLS barrier: ${outcome.kind}`);
    }),
  ]);
}

function observeIncomingMessage(port: number, path: string) {
  const incoming = Promise.withResolvers<IncomingMessage>();
  const requestStart = channel('http.client.request.start');
  const observe = (event: unknown) => {
    if (typeof event !== 'object' || event === null || !('request' in event)) return;
    const request = event.request;
    if (
      request instanceof ClientRequest &&
      request.path === path &&
      request.getHeader('host') === `${FIXTURE_HOSTNAME}:${port}`
    ) {
      request.once('response', (response: IncomingMessage) => {
        incoming.resolve(response);
      });
    }
  };
  requestStart.subscribe(observe);
  onTestFinished(() => {
    requestStart.unsubscribe(observe);
  });
  return incoming.promise;
}

function waitForBufferedBytes(message: IncomingMessage, minimum: number, requireComplete: boolean) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      message.off('readable', check);
      message.off('close', closed);
    };
    const check = () => {
      if (message.readableLength < minimum || (requireComplete && !message.complete)) return;
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error('The TLS response closed before reaching the synthetic framing barrier'));
    };
    message.on('readable', check);
    message.once('close', closed);
    check();
  });
}

describe('bounded Node HTTPS transport', () => {
  it('loads and verifies the synthetic DER fixture and binds a dynamic loopback port', async () => {
    const server = await localServer((_request, response) => response.end());
    expect(server.port).toBeGreaterThan(0);
    expect(server.requests).toHaveLength(0);
    expect(server.connections).toHaveLength(0);
  });

  it('pins one address with original Host and SNI and verifies the TLS name', async () => {
    const server = await localServer((_request, response) => {
      response.writeHead(200, [
        'Content-Type',
        'application/json',
        'Retry-After',
        '12',
        'Retry-After',
        '13',
      ]);
      response.end(BODY);
    });
    const input = {
      url: `${HOST_URL}:${server.port}/feed?cursor=synthetic`,
      address: LOOPBACK_ADDRESS,
      serverName: FIXTURE_HOSTNAME,
      headers: REQUEST_HEADERS,
      signal: new AbortController().signal,
    };
    const dispatch = createNodeHttpsDispatch({ ca: server.ca });
    const response = await dispatch(input);
    try {
      expect(response).toMatchObject({
        status: 200,
        retryAfter: ['12', '13'],
        contentType: ['application/json'],
        contentEncoding: [],
        contentLength: [],
      });
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]).toMatchObject({
        method: 'GET',
        target: '/feed?cursor=synthetic',
        serverName: FIXTURE_HOSTNAME,
        localAddress: LOOPBACK_ADDRESS,
        remoteAddress: LOOPBACK_ADDRESS,
        headers: { ...REQUEST_HEADERS, host: `${FIXTURE_HOSTNAME}:${server.port}` },
      });
      expect(server.connections).toHaveLength(1);
    } finally {
      response.body.close();
      response.body.close();
    }
    await server.socketsClosed();
    expect(server.dnsSpies.lookup).not.toHaveBeenCalled();
    expect(server.dnsSpies.promisesLookup).not.toHaveBeenCalled();
  });

  it('rejects a trusted leaf for the wrong hostname', async () => {
    const server = await localServer((_request, response) => response.end(BODY));
    const wrongName = 'wrong-name.example';
    const dispatch = createNodeHttpsDispatch({ ca: server.ca });
    await expect(
      dispatch({
        url: `https://${wrongName}:${server.port}/feed`,
        address: LOOPBACK_ADDRESS,
        serverName: wrongName,
        headers: REQUEST_HEADERS,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    await server.socketsClosed();
    expect(server.connections).toHaveLength(1);
    expect(server.requests).toHaveLength(0);
    expect(server.dnsSpies.lookup).not.toHaveBeenCalled();
    expect(server.dnsSpies.promisesLookup).not.toHaveBeenCalled();
  });

  it('rejects the matching name without fixture CA trust', async () => {
    const server = await localServer((_request, response) => response.end(BODY));
    const dispatch = createNodeHttpsDispatch();
    await expect(
      dispatch({
        url: `${HOST_URL}:${server.port}/feed`,
        address: LOOPBACK_ADDRESS,
        serverName: FIXTURE_HOSTNAME,
        headers: REQUEST_HEADERS,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    await server.socketsClosed();
    expect(server.connections).toHaveLength(1);
    expect(server.requests).toHaveLength(0);
    expect(server.dnsSpies.lookup).not.toHaveBeenCalled();
    expect(server.dnsSpies.promisesLookup).not.toHaveBeenCalled();
  });

  it('does not follow redirects and stops cancellation before or during body', async () => {
    const server = await localServer((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: `${HOST_URL}:${server.port}/follow` });
        response.flushHeaders();
        return;
      }
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': BODY.length,
      });
      response.flushHeaders();
    });

    const redirected = attemptAgainst(server);
    await expect(redirected.run('/redirect')).resolves.toEqual({
      kind: 'failed',
      reason: 'redirect',
      bytesRead: 0,
      response: { status: 302, headersAt: HEADERS_AT, retryAfter: null },
    });
    await server.socketsClosed();

    const alreadyCancelled = attemptAgainst(server);
    alreadyCancelled.cancel();
    await expect(alreadyCancelled.run('/pre-cancelled')).resolves.toEqual({
      kind: 'not_dispatched',
      reason: 'cancelled',
      bytesRead: 0,
      response: null,
    });
    expect(alreadyCancelled.dispatch).not.toHaveBeenCalled();

    for (const reason of ['cancelled', 'timeout'] as const) {
      const bodyRead = Promise.withResolvers<undefined>();
      const reading = attemptAgainst(server, (body) => ({
        isExhausted: () => body.isExhausted(),
        close: () => {
          body.close();
        },
        read: (maxBytes, signal) => {
          const chunk = body.read(maxBytes, signal);
          bodyRead.resolve(undefined);
          return chunk;
        },
      }));
      const result = reading.run(`/held-body-${reason}`);
      await reach(bodyRead.promise, result);
      if (reason === 'cancelled') reading.cancel();
      else reading.timeout();
      await expect(result).resolves.toEqual({
        kind: 'failed',
        reason,
        bytesRead: 0,
        response: { status: 200, headersAt: HEADERS_AT, retryAfter: null },
      });
      await server.socketsClosed();
    }
    expect(server.requests.map(({ target }) => target)).toEqual([
      '/redirect',
      '/held-body-cancelled',
      '/held-body-timeout',
    ]);
    expect(server.connections).toHaveLength(3);
  });

  it.each(['cancelled', 'timeout'] as const)(
    'closes a concrete request awaiting headers on %s',
    async (reason) => {
      const requestArrived = Promise.withResolvers<undefined>();
      const server = await localServer(() => {
        requestArrived.resolve(undefined);
      });
      const attempt = attemptAgainst(server);
      const result = attempt.run('/held-headers');
      await reach(requestArrived.promise, result);
      if (reason === 'cancelled') attempt.cancel();
      else attempt.timeout();
      await expect(result).resolves.toEqual({
        kind: 'failed',
        reason,
        bytesRead: 0,
        response: null,
      });
      await server.socketsClosed();
      expect(server.requests).toHaveLength(1);
      expect(server.connections).toHaveLength(1);
    },
  );

  it('closes a started concrete exchange when authorization rejects after headers', async () => {
    const server = await localServer((_request, response) => {
      response.writeHead(503, { 'retry-after': '12' });
      response.flushHeaders();
    });
    const attempt = attemptAgainst(server);
    await expect(
      attempt.run('/admission-failure', {
        authorizeAndStart: async (start) => {
          await start();
          throw new Error('synthetic admission failure');
        },
      }),
    ).resolves.toMatchObject({
      kind: 'failed',
      bytesRead: 0,
      response: {
        status: 503,
        headersAt: HEADERS_AT,
        retryAfter: { kind: 'delay_seconds', seconds: 12 },
      },
    });
    await server.socketsClosed();
    expect(server.requests).toHaveLength(1);
    expect(server.connections).toHaveLength(1);
  });

  it('reports truncated 503 bytes and rejects unread buffered bytes at the exact ceiling', async () => {
    const responseSocket = Promise.withResolvers<IncomingMessage['socket']>();
    const prefix = Buffer.from('busy');
    const extra = Buffer.from('!');
    const server = await localServer((request, response) => {
      if (request.url === '/truncated') {
        responseSocket.resolve(request.socket);
        response.writeHead(503, { 'content-length': 20, 'retry-after': '12' });
        response.write(prefix);
        return;
      }
      if (request.url === '/exact') {
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': BODY.length,
        });
        response.end(BODY);
        return;
      }
      response.writeHead(200, {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      });
      response.end(Buffer.concat([BODY, extra]));
    });

    const delivered = Promise.withResolvers<undefined>();
    const admit = Promise.withResolvers<undefined>();
    const firstRead = Promise.withResolvers<undefined>();
    const truncation = attemptAgainst(server, (body) => ({
      isExhausted: () => body.isExhausted(),
      close: () => {
        body.close();
      },
      read: (maxBytes, signal) => {
        const chunk = body.read(maxBytes, signal);
        firstRead.resolve(undefined);
        return chunk;
      },
    }));
    const truncatedIncoming = observeIncomingMessage(server.port, '/truncated');
    const truncated = truncation.run('/truncated', {
      authorizeAndStart: async (start) => {
        const response = await start();
        delivered.resolve(undefined);
        await admit.promise;
        return { started: true, response };
      },
    });
    await reach(delivered.promise, truncated);
    const partialMessage = await reach(truncatedIncoming, truncated);
    await reach(waitForBufferedBytes(partialMessage, prefix.length, false), truncated);
    expect(partialMessage.complete).toBe(false);
    truncation.updateUtcClock();
    admit.resolve(undefined);
    await reach(firstRead.promise, truncated);
    const socket = await responseSocket.promise;
    socket.destroy();
    await expect(truncated).resolves.toEqual({
      kind: 'failed',
      reason: 'transport',
      bytesRead: prefix.length,
      response: {
        status: 503,
        headersAt: HEADERS_AT,
        retryAfter: { kind: 'delay_seconds', seconds: 12 },
      },
    });
    await server.socketsClosed();

    const exact = attemptAgainst(server);
    const exactResult = await exact.run('/exact', { maxBodyBytes: BODY.length });
    expect(exactResult).toMatchObject({ kind: 'json_body', bytesRead: BODY.length });
    if (exactResult.kind !== 'json_body')
      throw new Error(`Expected exact-cap JSON, received ${exactResult.kind}`);
    expect([...exactResult.body]).toEqual([...BODY]);
    await server.socketsClosed();

    const bufferedIncoming = observeIncomingMessage(server.port, '/buffered');
    const bufferedAtAdmission = Promise.withResolvers<undefined>();
    let consumedBytes = 0;
    const bytesBeforeRead: number[] = [];
    const requestedLengths: number[] = [];
    const buffered = attemptAgainst(server, (body) => ({
      isExhausted: () => body.isExhausted(),
      close: () => {
        body.close();
      },
      read: async (maxBytes, signal) => {
        bytesBeforeRead.push(consumedBytes);
        requestedLengths.push(maxBytes);
        const chunk = await body.read(maxBytes, signal);
        consumedBytes += chunk?.length ?? 0;
        return chunk;
      },
    }));
    const atCap = buffered.run('/buffered', {
      maxBodyBytes: BODY.length,
      authorizeAndStart: async (start) => {
        const response = await start();
        const message = await bufferedIncoming;
        await waitForBufferedBytes(message, BODY.length + extra.length, true);
        bufferedAtAdmission.resolve(undefined);
        return { started: true, response };
      },
    });
    await reach(bufferedAtAdmission.promise, atCap);
    const completeMessage = await bufferedIncoming;
    expect(completeMessage.complete).toBe(true);
    expect(completeMessage.headers['content-length']).toBeUndefined();
    expect(completeMessage.headers['transfer-encoding']).toBe('chunked');
    await expect(atCap).resolves.toEqual({
      kind: 'failed',
      reason: 'body_limit',
      bytesRead: BODY.length,
      response: { status: 200, headersAt: HEADERS_AT, retryAfter: null },
    });
    expect(consumedBytes).toBe(BODY.length);
    expect(bytesBeforeRead).not.toContain(BODY.length);
    for (const [index, consumed] of bytesBeforeRead.entries()) {
      expect(requestedLengths[index]).toBeGreaterThan(0);
      expect(requestedLengths[index]).toBeLessThanOrEqual(BODY.length - consumed);
    }
    await server.socketsClosed();
    expect(server.requests.map(({ target }) => target)).toEqual([
      '/truncated',
      '/exact',
      '/buffered',
    ]);
    expect(server.connections).toHaveLength(3);
  });
});
