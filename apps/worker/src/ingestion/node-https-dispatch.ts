import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { DispatchBodyReader, HttpsDispatch } from './http-contracts.ts';
import { parseHttpsUrl } from './http-target.ts';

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

          if (
            isClosed ||
            signal.aborted ||
            message.destroyed ||
            message.errored
          ) {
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

export function createNodeHttpsDispatch(options?: {
  ca?: string;
}): HttpsDispatch {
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
