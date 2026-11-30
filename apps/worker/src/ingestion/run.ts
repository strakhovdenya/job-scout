import type { IngestionRun, Instant, StopCode, UUID } from '@job-scout/core';
import type {
  CommandResources,
  IngestionRepository,
  Lease,
} from '@job-scout/firestore';
import type { EffectiveSourceSettings } from './config.ts';
import type { AttemptInput, AttemptResult } from './http-contracts.ts';

export type VerifiedFixtureTarget =
  | {
      environment: 'local';
      emulatorHost: '127.0.0.1:8080';
      projectId: 'demo-job-scout';
    }
  | {
      environment: 'test';
      emulatorHost: '127.0.0.1:8080';
      projectId: 'demo-job-scout-test';
    };

export interface RunIngestionInput {
  mode: 'offline';
  target: VerifiedFixtureTarget;
  settings: EffectiveSourceSettings;
  signal: AbortSignal;
}

export type DueMaintenanceResult =
  { kind: 'ready' } | { kind: 'cleanup_pending'; reason: StopCode };

export interface RunIngestionDeps {
  repository: IngestionRepository;
  command: CommandResources;
  attempt: (input: AttemptInput) => Promise<AttemptResult>;
  now: () => Instant;
  elapsedMs: () => number;
  createRunId: () => UUID;
  sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;
  jitterMs: () => number;
  runDueMaintenance: (input: {
    lease: Lease;
    now: Instant;
    deadlineMs: number;
    signal: AbortSignal;
  }) => Promise<DueMaintenanceResult>;
}

export type RunPassResult =
  | { kind: 'completed'; run: IngestionRun; exitCode: 0 | 1 | 2 | 130 | 143 }
  | { kind: 'refused'; reason: StopCode; exitCode: 1 }
  | {
      kind: 'uncertain';
      runId: UUID;
      reason: StopCode;
      exitCode: 1 | 2 | 130 | 143;
    };

export function runIngestionPass(
  _input: RunIngestionInput,
  _deps: RunIngestionDeps,
): Promise<RunPassResult> {
  return Promise.reject(
    new Error('runIngestionPass is a test-session scaffold'),
  );
}
