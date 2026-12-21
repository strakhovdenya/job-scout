import {
  loadRuntimeConfig,
  type IngestionRun,
  type RuntimeConfig,
  type SourceHealth,
  type StopCode,
} from '@job-scout/core';
import {
  createIngestionCommand,
  IngestionRepositoryError,
  type IngestionClocks,
  type IngestionRepository,
  type RunQuery,
} from '@job-scout/firestore';
import { resolveSourceSettings } from './config.ts';
import {
  isVerifiedFixtureTarget,
  runIngestionPass,
  type VerifiedFixtureTarget,
  type RunIngestionDeps,
} from './run.ts';
import type { AttemptInput, AttemptResult } from './http-contracts.ts';

const RUN_LIMIT_MS = 420_000;
const INSPECTION_LIMIT_MS = 30_000;
const SHUTDOWN_LIMIT_MS = 5_000;
const commands = ['run', 'health', 'runs', 'resume'] as const;
type CommandName = (typeof commands)[number];
type Command =
  { kind: 'run' | 'health' | 'resume' } | { kind: 'runs'; query: RunQuery };

export interface PersistentCliConnection {
  repository: IngestionRepository;
  statusRepository?: NonNullable<RunIngestionDeps['statusRepository']>;
  close(): Promise<void>;
}

export interface PersistentCliDeps {
  env: Readonly<Record<string, string | undefined>>;
  now: () => string;
  elapsedMs: () => number;
  createRunId: () => string;
  signal: AbortSignal;
  attempt: (input: AttemptInput) => Promise<AttemptResult>;
  readSourceSettings: () => Promise<unknown>;
  persistent?: {
    connect: (
      runtime: RuntimeConfig,
      clocks: IngestionClocks,
      signal: AbortSignal,
    ) => Promise<PersistentCliConnection>;
    createDatasetId: () => string;
    sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;
    jitterMs: () => number;
  };
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export function isPersistentCommand(
  name: string | undefined,
): name is CommandName {
  return commands.some((command) => command === name);
}

export function persistentCommandLimitMs(name: CommandName): number {
  return name === 'run' ? RUN_LIMIT_MS : INSPECTION_LIMIT_MS;
}

function parseOptions(
  kind: CommandName,
  options: readonly string[],
): Command | null {
  const seen = new Set<string>();
  const query: RunQuery = {};
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const value = options[index + 1];
    if (flag === undefined || value === undefined || seen.has(flag)) {
      return null;
    }
    seen.add(flag);
    if (flag === '--target' && value === 'fixtures') {
      continue;
    }
    if (kind === 'resume' && flag === '--source' && value === 'jobicy') {
      continue;
    }
    if (
      kind === 'runs' &&
      flag === '--limit' &&
      /^(?:[1-9]|[1-4][0-9]|50)$/u.test(value)
    ) {
      query.limit = Number(value);
      continue;
    }
    if (
      kind === 'runs' &&
      flag === '--after' &&
      value.length <= 4_096 &&
      /^[A-Za-z0-9_-]+$/u.test(value)
    ) {
      query.after = value;
      continue;
    }
    return null;
  }
  if (kind === 'resume' && !seen.has('--source')) {
    return null;
  }
  return kind === 'runs' ? { kind, query } : { kind };
}

function verifiedRuntime(env: PersistentCliDeps['env']): {
  target: VerifiedFixtureTarget;
  runtime: RuntimeConfig;
} {
  const target = {
    environment: env.JOBSCOUT_ENV,
    emulatorHost: env.FIRESTORE_EMULATOR_HOST,
    projectId: env.GOOGLE_CLOUD_PROJECT,
  };
  const runtime = loadRuntimeConfig(env);
  if (
    runtime.providerMode !== 'offline' ||
    env.JOBSCOUT_PROVIDER_MODE !== 'offline'
  ) {
    throw new IngestionRepositoryError('live_mode_blocked');
  }
  if (
    !isVerifiedFixtureTarget(target) ||
    runtime.environment !== target.environment ||
    runtime.googleCloudProject !== target.projectId ||
    runtime.firestore.mode !== 'emulator' ||
    runtime.firestore.emulatorHost !== target.emulatorHost
  ) {
    throw new IngestionRepositoryError('invalid_input');
  }
  return { target, runtime };
}

function displayRun(run: IngestionRun) {
  const {
    id: _id,
    pilotId: _pilotId,
    slotId: _slotId,
    sources,
    ...summary
  } = run;
  return {
    ...summary,
    sources: sources.map(({ effectiveSettings, ...counters }) => {
      const { kind, enabled, policyState, blockReason } = effectiveSettings;
      return {
        ...counters,
        effectiveSettings: { kind, enabled, policyState, blockReason },
      };
    }),
  };
}

function displayHealth(health: SourceHealth) {
  const { retryReceiptUncertain, statusApplication, ...tracks } = health;
  const { batch, recoveryRequired } = statusApplication;
  return {
    ...tracks,
    retryReceiptUncertain: retryReceiptUncertain !== null,
    statusApplication: {
      batch:
        batch === null
          ? null
          : {
              memberCount: batch.memberCount,
              appliedCount: batch.appliedCount,
            },
      recoveryRequired,
    },
  };
}

type Output =
  { status: number; value: object } | { status: 1; reason: StopCode };

async function resume(
  repository: IngestionRepository,
  deps: PersistentCliDeps,
  policyRevision: string,
): Promise<Output> {
  const acquisition = await repository.acquireLease(deps.createRunId());
  if (!acquisition.ok) {
    return { status: 1, reason: acquisition.reason };
  }
  const { lease } = acquisition;
  const result = await repository.resumeCollection({
    lease,
    source: 'jobicy',
    policyRevision,
  });
  if (!result.ok && result.reason === 'commit_uncertain') {
    return { status: 1, reason: result.reason };
  }
  await repository.releaseLease(lease);
  return result.ok
    ? { status: 0, value: { kind: 'resumed', source: 'jobicy' } }
    : { status: 1, reason: result.reason };
}

export async function runPersistentIngestionCli(
  kind: CommandName,
  args: readonly string[],
  deps: PersistentCliDeps,
): Promise<number> {
  const entry = deps.elapsedMs();
  const command = parseOptions(kind, args);
  if (command === null) {
    deps.stderr('invalid_arguments');
    return 1;
  }
  const factory = deps.persistent;
  if (factory === undefined) {
    deps.stderr('fixture_unavailable');
    return 1;
  }
  const { signal, now, elapsedMs, createRunId } = deps;
  const budget = persistentCommandLimitMs(kind);
  const resources = createIngestionCommand(entry + budget, kind === 'run');
  const exitOnCancel = () => (signal.reason === 143 ? 143 : 130);
  const shortenForShutdown = () => {
    resources.deadlineMs = Math.min(
      resources.deadlineMs,
      elapsedMs() + SHUTDOWN_LIMIT_MS,
    );
  };
  signal.addEventListener('abort', shortenForShutdown, { once: true });

  let connection: PersistentCliConnection | undefined;
  let output: Output;
  try {
    const { target, runtime } = verifiedRuntime(deps.env);
    if (signal.aborted) {
      return exitOnCancel();
    }
    const settings =
      kind === 'run' || kind === 'resume'
        ? resolveSourceSettings({
            runtime,
            source: 'jobicy',
            settings: await deps.readSourceSettings(),
            now: now(),
          })
        : null;
    if (
      settings?.kind === 'unavailable' ||
      (kind === 'resume' && settings?.kind !== 'fixture_ready')
    ) {
      throw new IngestionRepositoryError(
        settings?.blockReason ?? 'invalid_settings',
      );
    }
    signal.throwIfAborted();
    if (elapsedMs() >= resources.deadlineMs) {
      throw new IngestionRepositoryError('time_cap');
    }
    connection = await factory.connect(
      runtime,
      {
        now,
        elapsedMs,
        command: resources,
        createDatasetId: factory.createDatasetId,
      },
      signal,
    );
    const { repository } = connection;
    if (command.kind === 'runs') {
      const page = await repository.listRuns(command.query);
      output = {
        status: 0,
        value: {
          items: page.items.map(displayRun),
          hasMore: page.next !== null,
        },
      };
    } else if (command.kind === 'health') {
      const health = await repository.readHealth();
      output = { status: 0, value: { sources: health.map(displayHealth) } };
    } else if (
      command.kind === 'resume' &&
      settings?.kind === 'fixture_ready'
    ) {
      output = await resume(repository, deps, settings.policyRevision);
    } else if (command.kind === 'run' && settings !== null) {
      const result = await runIngestionPass(
        { mode: 'offline', target, settings, signal },
        {
          repository,
          ...(connection.statusRepository === undefined
            ? {}
            : { statusRepository: connection.statusRepository }),
          command: resources,
          now,
          elapsedMs,
          createRunId,
          attempt: deps.attempt,
          sleep: factory.sleep,
          jitterMs: factory.jitterMs,
          runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
        },
      );
      if (result.kind === 'completed') {
        output = {
          status: result.exitCode,
          value: { kind: result.kind, run: displayRun(result.run) },
        };
      } else {
        output = {
          status: result.exitCode,
          value: { kind: result.kind, reason: result.reason },
        };
      }
    } else {
      output = { status: 1, reason: 'invalid_settings' };
    }
  } catch (error) {
    output = {
      status: 1,
      reason:
        error instanceof IngestionRepositoryError
          ? error.reason
          : 'storage_failure',
    };
  } finally {
    try {
      await connection?.close();
      if (elapsedMs() >= resources.deadlineMs) {
        output = { status: 1, reason: 'time_cap' };
      }
    } catch {
      output = { status: 1, reason: 'storage_failure' };
    } finally {
      signal.removeEventListener('abort', shortenForShutdown);
    }
  }
  if ('value' in output) {
    deps.stdout(JSON.stringify(output.value));
  } else {
    deps.stderr(output.reason);
  }
  return signal.aborted ? exitOnCancel() : output.status;
}
