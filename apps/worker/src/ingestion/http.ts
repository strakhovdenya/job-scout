import type { AttemptFailure, AttemptId, SourceKey } from '@job-scout/core';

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

export function createHttpAttempt(
  _deps: HttpAttemptDeps,
): (input: AttemptInput) => Promise<AttemptResult> {
  throw new Error('T1a baseline placeholder: createHttpAttempt');
}

export function createNodeHttpsDispatch(_options?: { ca?: string }): HttpsDispatch {
  throw new Error('T1a baseline placeholder: createNodeHttpsDispatch');
}
