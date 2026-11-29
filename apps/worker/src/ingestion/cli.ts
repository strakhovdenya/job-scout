import type { AttemptInput, AttemptResult } from './http-contracts.ts';

export interface PreviewCliDeps {
  env: Readonly<Record<string, string | undefined>>;
  readSourceSettings: () => Promise<unknown>;
  now: () => string;
  elapsedMs: () => number;
  createRunId: () => string;
  signal: AbortSignal;
  attempt: (input: AttemptInput) => Promise<AttemptResult>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export function runIngestionCli(
  _args: readonly string[],
  _deps: PreviewCliDeps,
): Promise<number> {
  throw new Error('T1b ingestion CLI is pending implementation');
}
