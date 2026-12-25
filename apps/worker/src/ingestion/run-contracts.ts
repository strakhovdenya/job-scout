import type { IngestionRun, Instant, StopCode, UUID } from '@job-scout/core';
import type {
  CommandResources,
  IngestionRepository,
  createIngestionRepository,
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

export interface VerifiedOwnerFirstTestTarget {
  environment: 'local' | 'test';
  emulatorHost: '127.0.0.1:8083';
  projectId: 'demo-job-scout-first-test';
}

export interface VerifiedProductionTarget {
  environment: 'production';
  projectId: string;
}

export type RunIngestionInput = {
  settings: EffectiveSourceSettings;
  signal: AbortSignal;
} & (
  | { mode: 'offline'; target: VerifiedFixtureTarget }
  | { mode: 'owner_first_test'; target: VerifiedOwnerFirstTestTarget }
  | {
      mode: 'production';
      target: VerifiedProductionTarget | Readonly<Record<string, unknown>>;
    }
);

export type DueMaintenanceResult =
  | { kind: 'ready' }
  | { kind: 'maintenance_only' }
  | { kind: 'cleanup_pending'; reason: StopCode };

export interface RunIngestionDeps {
  repository: IngestionRepository;
  statusRepository?: Pick<
    ReturnType<typeof createIngestionRepository>,
    | 'readHealth'
    | 'listStatusCandidates'
    | 'commitStatus'
    | 'finishStatusRecovery'
  >;
  command: CommandResources;
  foregroundCadence?: boolean;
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
