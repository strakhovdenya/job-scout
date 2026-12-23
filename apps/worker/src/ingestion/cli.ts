import {
  loadRuntimeConfig,
  sourceKeySchema,
  type RuntimeConfig,
  type SourceKey,
} from '@job-scout/core';
import { resolveSourceSettings } from './config.ts';
import {
  isPersistentCommand,
  runPersistentIngestionCli,
  type PersistentCliDeps,
} from './persistent-cli.ts';
import { previewJobicy } from './preview.ts';

const PREVIEW_COMMAND_LIMIT_MS = 420_000;

export type PreviewCliDeps = PersistentCliDeps;

function parseArgs(
  args: readonly string[],
): { command: 'config' | 'preview'; source: SourceKey } | null {
  const [command, ...options] = args;
  if (command !== 'config' && command !== 'preview') {
    return null;
  }

  let source: SourceKey | undefined;
  let hasTarget = false;
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const value = options[index + 1];
    if (flag === '--target' && value === 'fixtures' && !hasTarget) {
      hasTarget = true;
      continue;
    }
    if (flag !== '--source' || source !== undefined) {
      return null;
    }
    const parsed = sourceKeySchema.safeParse(value);
    if (!parsed.success) {
      return null;
    }
    source = parsed.data;
  }

  if (command === 'preview' && source === undefined) {
    return null;
  }
  return { command, source: source ?? 'jobicy' };
}

function serializeOutput(value: object): string {
  return JSON.stringify(value).replace(
    /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (character) =>
      character
        .split('')
        .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
        .join(''),
  );
}

export async function runIngestionCli(
  args: readonly string[],
  deps: PreviewCliDeps,
): Promise<number> {
  const [name, ...options] = args;
  if (isPersistentCommand(name)) {
    return runPersistentIngestionCli(name, options, deps);
  }
  const command = parseArgs(args);
  if (command === null) {
    deps.stderr('invalid_arguments');
    return 1;
  }

  const deadlineMs = deps.elapsedMs() + PREVIEW_COMMAND_LIMIT_MS;
  let runtime: RuntimeConfig;
  try {
    runtime = loadRuntimeConfig(deps.env);
  } catch {
    deps.stderr('invalid_runtime');
    return 1;
  }

  let settings: unknown;
  if (command.source === 'jobicy') {
    try {
      settings = await deps.readSourceSettings();
    } catch {
      deps.stderr('invalid_settings');
      return 1;
    }
  }

  const now = deps.now();
  const effective = resolveSourceSettings({
    runtime,
    source: command.source,
    settings,
    now,
  });
  if (command.command === 'config') {
    const { settings: _settings, ...safeConfig } = effective;
    deps.stdout(serializeOutput({ target: 'fixtures', ...safeConfig }));
    return effective.kind === 'unavailable' ? 1 : 0;
  }
  if (effective.kind !== 'fixture_ready') {
    deps.stderr(effective.blockReason);
    return 1;
  }
  if (effective.source !== 'jobicy') {
    deps.stderr('unsupported_source');
    return 1;
  }

  const summary = await previewJobicy(
    effective,
    now,
    deps.createRunId(),
    deps,
    deadlineMs,
  );
  deps.stdout(serializeOutput(summary));
  switch (summary.outcome) {
    case 'success':
      return 0;
    case 'cancelled':
      return 130;
    case 'failed':
      return 1;
    case 'bounded':
    case 'partial':
      return 2;
  }
}
