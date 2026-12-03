import { createPrivateKey, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { GroqOfflineTransport, GroqPhysicalStart } from '@job-scout/agent';
import { onTestFinished } from 'vitest';
import { z } from 'zod';

const certificateFixture = z.strictObject({
  syntheticCaDer: z.string(),
  syntheticServerCertDer: z.string(),
  syntheticServerKeyDer: z.string(),
});

function certificate() {
  const file = new URL(
    '../../../../../../packages/agent/src/test-fixtures/b1/synthetic-tls.json',
    import.meta.url,
  );
  const fixture = certificateFixture.parse(
    JSON.parse(readFileSync(file, 'utf8')),
  );
  const ca = new X509Certificate(Buffer.from(fixture.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(
    Buffer.from(fixture.syntheticServerCertDer, 'base64'),
  );
  const key = createPrivateKey({
    key: Buffer.from(fixture.syntheticServerKeyDer, 'base64'),
    type: 'pkcs8',
    format: 'der',
  });
  return {
    ca: ca.toString(),
    cert: cert.toString(),
    key: key.export({
      type: 'pkcs8',
      format: 'pem',
    }),
  };
}

export interface WorkerGroqRequest {
  readonly body: Buffer;
  readonly authorization: string | undefined;
  readonly response: ServerResponse;
}

export async function workerGroqListener(
  handle: (request: WorkerGroqRequest) => Promise<void>,
  observeStart: (request: GroqPhysicalStart) => void,
) {
  const { ca, cert, key } = certificate();
  const sockets = new Set<Duplex>();
  const errors: unknown[] = [];
  const starts: GroqPhysicalStart[] = [];
  const requests: WorkerGroqRequest[] = [];

  async function respond(message: IncomingMessage, response: ServerResponse) {
    const body = Buffer.concat(await message.toArray());
    const request = {
      body,
      authorization: message.headers.authorization,
      response,
    };
    requests.push(request);
    await handle(request);
  }

  const server = createServer({ cert, key }, (message, response) => {
    respond(message, response).catch((error: unknown) => {
      errors.push(error);
      response.destroy();
    });
  });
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
    throw new Error('Expected disposable Groq listener address');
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
    ca,
    resolve(hostname) {
      if (hostname !== 'api.groq.com') {
        throw new Error('Unexpected screening hostname');
      }
      return Promise.resolve('127.0.0.1');
    },
    observeStart(request) {
      starts.push(request);
      observeStart(request);
    },
  };
  return { starts, requests, errors, transport };
}
