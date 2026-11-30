import { vi } from 'vitest';
import type { PreviewCliDeps } from '../../cli.ts';
import type {
  AttemptInput,
  AttemptResult,
  DispatchResponse,
} from '../../http-contracts.ts';
import { fixtureEnv, fixtureSettings, observedAt, runId } from './settings.ts';

const headers = { status: 200, headersAt: observedAt, retryAfter: null };

export const fixturePageAttempt = (envelope: unknown): AttemptResult => {
  const body = new TextEncoder().encode(JSON.stringify(envelope));
  return { kind: 'json_body', response: headers, bytesRead: body.length, body };
};

export const recordFixtureCli = ({
  env = fixtureEnv,
  readSourceSettings = () => Promise.resolve(fixtureSettings),
  results = [],
}: {
  env?: PreviewCliDeps['env'];
  readSourceSettings?: PreviewCliDeps['readSourceSettings'];
  results?: readonly AttemptResult[];
} = {}) => {
  const start = vi.fn<() => Promise<DispatchResponse>>().mockResolvedValue({
    status: 200,
    retryAfter: [],
    contentType: ['application/json'],
    contentEncoding: [],
    contentLength: [],
    body: {
      read: () => Promise.resolve(null),
      isExhausted: () => true,
      close: vi.fn(),
    },
  });
  let nextResponse = 0;
  const attempt = vi.fn(async (input: AttemptInput): Promise<AttemptResult> => {
    const result = results[nextResponse];
    nextResponse += 1;
    if (result === undefined) {
      throw new Error('Unexpected unscripted fixture attempt');
    }
    if (result.kind !== 'not_dispatched') {
      const admission = await input.authorizeAndStart(start);
      if (!admission.started) {
        return {
          kind: 'not_dispatched',
          reason: admission.reason,
          bytesRead: 0,
          response: null,
        };
      }
    }
    return result;
  });
  const output: string[] = [];
  const deps: PreviewCliDeps = {
    env,
    readSourceSettings,
    now: () => observedAt,
    elapsedMs: () => 0,
    createRunId: () => runId,
    signal: new AbortController().signal,
    attempt,
    stdout: (line) => {
      output.push(line);
    },
    stderr: (line) => {
      output.push(line);
    },
  };
  return { deps, attempt, start, output };
};
