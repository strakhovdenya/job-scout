import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type {
  GroqOfflineTransport,
  GroqRequestDescriptor,
} from './groq-contracts.ts';

export const groqAuthority = 'api.groq.com';
export const groqModel = 'openai/gpt-oss-20b';
export const groqPath = '/openai/v1/chat/completions';
const responseLimit = 128 * 1024;
const prohibitedNetworks: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
];

export function groqHeaders(bodyBytes: number) {
  return {
    host: groqAuthority,
    accept: 'application/json',
    'accept-encoding': 'identity',
    'content-type': 'application/json',
    'content-length': String(bodyBytes),
    connection: 'close',
  };
}

export async function resolveGroqAddress(
  signal: AbortSignal,
  offline?: GroqOfflineTransport,
): Promise<string | undefined> {
  if (offline) {
    if (
      !Number.isInteger(offline.port) ||
      offline.port < 1 ||
      offline.port > 65535 ||
      !offline.ca ||
      offline.ca.length > 32_768
    ) {
      return;
    }
    const address = await offline.resolve(groqAuthority, signal);
    return address === '127.0.0.1' ? address : undefined;
  }
  const { address } = await lookup(groqAuthority, { family: 4 });
  return isPublicProviderIpv4(address) ? address : undefined;
}

export function isPublicProviderIpv4(address: string) {
  const blocked = new BlockList();
  for (const [network, bits] of prohibitedNetworks) {
    blocked.addSubnet(network, bits);
  }
  return isIPv4(address) && !blocked.check(address);
}

export interface GroqHttpResponse {
  readonly status: number;
  readonly retryAfter: string | undefined;
  readonly body: Buffer | null;
  readonly interrupted?: boolean;
}

export async function boundedResponse(
  response: IncomingMessage,
  readBody: (status: number) => boolean,
): Promise<GroqHttpResponse> {
  const status = response.statusCode ?? 0;
  const retryAfter = response.headers['retry-after'];
  const framing = response.headers['transfer-encoding'];
  const encoding = response.headers['content-encoding'];
  const length = response.headers['content-length'];
  const rejected = { status, retryAfter, body: null };
  if (
    !readBody(status) ||
    (encoding !== undefined && encoding !== 'identity') ||
    (framing !== undefined && framing !== 'chunked') ||
    (length !== undefined &&
      (!/^\d+$/.test(length) || Number(length) > responseLimit))
  ) {
    response.destroy();
    return rejected;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk) || bytes + chunk.length > responseLimit) {
        response.destroy();
        return rejected;
      }
      bytes += chunk.length;
      chunks.push(chunk);
    }
  } catch {
    return { ...rejected, interrupted: true };
  }
  if (
    !response.complete ||
    (length !== undefined && bytes !== Number(length))
  ) {
    return { ...rejected, interrupted: true };
  }
  return { status, retryAfter, body: Buffer.concat(chunks, bytes) };
}

/** Call only from the synchronous, one-use authorization boundary. */
export function startGroqHttps(
  descriptor: GroqRequestDescriptor,
  body: Buffer,
  address: string,
  credential: string,
  signal: AbortSignal,
  offline?: GroqOfflineTransport,
  inspectGenerationErrors = false,
): Promise<GroqHttpResponse | null> {
  const result = Promise.withResolvers<GroqHttpResponse | null>();
  const outgoing = request({
    hostname: address,
    port: offline?.port ?? 443,
    servername: groqAuthority,
    path: groqPath,
    method: 'POST',
    headers: {
      ...groqHeaders(body.length),
      authorization: 'Bearer ' + credential,
    },
    agent: false,
    ca: offline?.ca,
    rejectUnauthorized: true,
    maxHeaderSize: 16 * 1024,
    signal,
  });
  let responseReceived = false;
  outgoing.once('response', (response) => {
    responseReceived = true;
    void boundedResponse(
      response,
      (status) => status === 200 || (inspectGenerationErrors && status === 400),
    ).then(
      (value) => {
        outgoing.destroy();
        result.resolve(value);
      },
      () => {
        outgoing.destroy();
        result.resolve(null);
      },
    );
  });
  outgoing.once('upgrade', (_response, socket) => {
    socket.destroy();
    result.resolve(null);
  });
  outgoing.once('error', (error) => {
    if (!responseReceived) {
      const code = 'code' in error ? String(error.code) : '';
      const invalid =
        code.startsWith('HPE_') ||
        code.startsWith('ERR_TLS_') ||
        code === 'EPROTO' ||
        /CERT|SIGNATURE/.test(code);
      result.resolve({
        status: 0,
        body: null,
        retryAfter: undefined,
        interrupted: !invalid,
      });
    }
  });
  outgoing.once('close', () => {
    if (!responseReceived) {
      result.resolve(null);
    }
  });
  try {
    offline?.observeStart({ ...descriptor, address });
    outgoing.end(body);
  } catch {
    outgoing.destroy();
  }
  return result.promise;
}
