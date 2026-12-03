import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { onTestFinished } from 'vitest';
import type { GroqOfflineTransport, GroqPhysicalStart } from '../../index.ts';
import fixture from './synthetic-tls.json' with { type: 'json' };

interface ObservedRequest {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly sni: string | false | null | undefined;
  readonly localAddress: string | undefined;
  readonly body: Buffer;
  readonly response: ServerResponse;
}

export async function listenForGroq(
  handle: (request: ObservedRequest) => void,
) {
  const ca = new X509Certificate(Buffer.from(fixture.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(
    Buffer.from(fixture.syntheticServerCertDer, 'base64'),
  );
  const key = createPrivateKey({
    key: Buffer.from(fixture.syntheticServerKeyDer, 'base64'),
    type: 'pkcs8',
    format: 'der',
  });
  const serverKey = key.export({ type: 'pkcs8', format: 'pem' });
  const requests: ObservedRequest[] = [];
  const starts: GroqPhysicalStart[] = [];
  const resolutions: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer(
    { cert: cert.toString(), key: serverKey },
    (request, response) => {
      request
        .toArray()
        .then((chunks) => {
          const socket = request.socket;
          const observed = {
            method: request.method,
            path: request.url,
            headers: request.headers,
            sni: socket instanceof TLSSocket ? socket.servername : undefined,
            localAddress: socket.localAddress,
            body: Buffer.concat(chunks),
            response,
          };
          requests.push(observed);
          handle(observed);
        })
        .catch(() => {
          response.destroy();
        });
    },
  );
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  });

  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected loopback TLS listener');
  }
  onTestFinished(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  });
  const transport: GroqOfflineTransport = {
    port: address.port,
    ca: ca.toString(),
    resolve(hostname) {
      resolutions.push(hostname);
      if (hostname !== 'api.groq.com') {
        throw new Error('Unexpected DNS authority');
      }
      return Promise.resolve('127.0.0.1');
    },
    observeStart(start) {
      starts.push(start);
    },
  };
  return { requests, resolutions, starts, transport };
}
