import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { onTestFinished } from 'vitest';
import { authority } from './campaign.ts';
import fixture from './synthetic-tls.json' with { type: 'json' };

export interface CapturedPost {
  readonly message: IncomingMessage;
  readonly body: Buffer;
  readonly response: ServerResponse;
  readonly localAddress: string | undefined;
}

export async function decisionsHttps(
  handle: (post: CapturedPost) => void | Promise<void>,
) {
  const ca = new X509Certificate(Buffer.from(fixture.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(
    Buffer.from(fixture.syntheticServerCertDer, 'base64'),
  );
  const key = createPrivateKey({
    key: Buffer.from(fixture.syntheticServerKeyDer, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const requests: CapturedPost[] = [];
  const errors: unknown[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer(
    {
      cert: cert.toString(),
      key: key.export({ type: 'pkcs8', format: 'pem' }),
    },
    (message, response) => {
      const localAddress = message.socket.localAddress;
      void message
        .toArray()
        .then(async (chunks) => {
          const request = {
            message,
            body: Buffer.concat(chunks),
            response,
            localAddress,
          };
          requests.push(request);
          await handle(request);
        })
        .catch((error: unknown) => {
          errors.push(error);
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
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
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
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected the disposable HTTPS listener address');
  }
  return {
    requests,
    errors,
    transport: {
      port: address.port,
      ca: ca.toString(),
      resolve(hostname: string) {
        if (hostname !== authority) {
          throw new Error('Unexpected screening hostname');
        }
        return Promise.resolve('127.0.0.1');
      },
      observeStart() {
        // Server receipts supply the independent physical request count.
      },
    },
  };
}
