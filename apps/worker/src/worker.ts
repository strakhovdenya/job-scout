import { randomUUID } from 'node:crypto';
import {
  loadRuntimeConfig,
  loadWorkerJobEnv,
  type RuntimeConfig,
} from '@job-scout/core';
import type { Logger } from './logger.ts';
import {
  createDefaultProductionSeams,
  executeProductionPipeline,
  PRODUCTION_OPERATION,
  type ProductionPipelineSeams,
} from './production-pipeline.ts';
import { loadScreeningRuntimeSettings } from './screening/runtime-settings.ts';

export const BOOTSTRAP_OPERATION = 'worker.bootstrap';

export interface WorkerDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  /** Verifies database reachability; injected so the worker stays testable without Firestore. */
  readonly checkDatabase: (config: RuntimeConfig) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly utcNow?: () => number;
  readonly wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly createRunId?: () => string;
  readonly production?: ProductionPipelineSeams;
}

const MAX_WAIT_PASSES = 5;

function waitOnce(ms: number, signal?: AbortSignal): Promise<void> {
  const delayMs = Math.max(1, Math.ceil(ms));
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits at least `ms` according to `clockNow` (default `performance.now()`),
 * guarding against Node.js `setTimeout` waking up a fraction of a millisecond
 * early and triggering `spacing_wait` / `rate_wait` aborts in `run-feed.ts`.
 */
export async function defaultWait(
  ms: number,
  signal?: AbortSignal,
  clockNow: () => number = () => performance.now(),
  sleepOnce: (
    delayMs: number,
    waitSignal?: AbortSignal,
  ) => Promise<void> = waitOnce,
): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  const target = clockNow() + ms;
  for (let pass = 0; pass < MAX_WAIT_PASSES; pass += 1) {
    const remaining = target - clockNow();
    if (remaining <= 0 || signal?.aborted) {
      return;
    }
    await sleepOnce(remaining, signal);
  }
}

function redactSecret(message: string, secret: string | undefined): string {
  const trimmed = secret?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return message;
  }
  return message.replaceAll(trimmed, '[REDACTED]');
}

/**
 * Executes one bounded worker run and returns the process exit code.
 *
 * - `offline`: validates configuration, verifies Firestore reachability, logs bootstrap, exits 0.
 * - `live_integration`: runs the bounded production ingestion + direct ranking pipeline.
 */
export async function runWorker(deps: WorkerDependencies): Promise<number> {
  const { logger } = deps;
  const signal = deps.signal ?? new AbortController().signal;
  const now = deps.now ?? (() => performance.now());
  const utcNow = deps.utcNow ?? (() => Date.now());
  const wait = deps.wait ?? defaultWait;
  const createRunId = deps.createRunId ?? randomUUID;

  logger.log('INFO', 'Worker starting.', {
    operation: BOOTSTRAP_OPERATION,
    nodeVersion: process.version,
    cloudRunExecution: deps.env.CLOUD_RUN_EXECUTION ?? null,
    cloudRunTaskIndex: deps.env.CLOUD_RUN_TASK_INDEX ?? null,
  });

  let activeOperation = BOOTSTRAP_OPERATION;

  try {
    const config = loadRuntimeConfig(deps.env);
    const screeningRuntime = loadScreeningRuntimeSettings(deps.env);
    const workerEnv = loadWorkerJobEnv(deps.env);

    await deps.checkDatabase(config);

    if (config.providerMode === 'offline') {
      logger.log('INFO', 'Worker bootstrap completed.', {
        operation: BOOTSTRAP_OPERATION,
        environment: config.environment,
        providerMode: config.providerMode,
        firestoreMode: config.firestore.mode,
        processedVacancies: 0,
        screeningRuntime: {
          directRanking: screeningRuntime.directRanking,
          maxConcurrency: screeningRuntime.maxConcurrency,
          rpm: screeningRuntime.rpm,
          tpm: screeningRuntime.tpm,
          attemptTimeoutMs: screeningRuntime.attemptTimeoutMs,
          maxCooldownWaitMs: screeningRuntime.maxCooldownWaitMs,
        },
      });
      return 0;
    }

    if (config.providerMode !== 'live_integration') {
      throw new Error(
        `Unsupported worker provider mode: ${config.providerMode}`,
      );
    }

    activeOperation = PRODUCTION_OPERATION;
    const seams =
      deps.production ??
      createDefaultProductionSeams(config, { now, utcNow, wait });

    return await executeProductionPipeline({
      config,
      workerEnv,
      screeningRuntime,
      logger,
      signal,
      now,
      utcNow,
      wait,
      createRunId,
      seams,
    });
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = redactSecret(rawMessage, deps.env.GEMINI_API_KEY);
    logger.log(
      'ERROR',
      activeOperation === PRODUCTION_OPERATION
        ? 'Worker production run failed.'
        : 'Worker bootstrap failed.',
      {
        operation: activeOperation,
        error: safeMessage,
      },
    );
    if (signal.aborted && signal.reason === 143) {
      return 143;
    }
    return 1;
  }
}
