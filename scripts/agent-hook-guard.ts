import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface HookToolCall {
  name?: unknown;
  args?: unknown;
}

export interface PreToolUsePayload {
  hookEventName?: unknown;
  toolCall?: HookToolCall;
}

export interface PreToolUseDecision {
  decision?: 'allow' | 'deny' | 'ask' | 'force_ask';
  reason?: string;
}

const commandSegmentStart = String.raw`(?:^|[;&|]\s*)`;
const winExe = String.raw`(?:\.(?:cmd|exe))?`;
const pythonInstallPattern = new RegExp(
  `${commandSegmentStart}(?:pip3?${winExe}|uv${winExe}\\s+pip|conda${winExe})\\s+install\\b`,
  'i',
);
const foreignPackageManagerPattern = new RegExp(
  `${commandSegmentStart}(?:npm${winExe}\\s+(?:install|i|add)|yarn${winExe}\\s+add|bun${winExe}\\s+add)\\b`,
  'i',
);
const pythonRuntimePattern = new RegExp(
  `${commandSegmentStart}(?:python3?|py)(?:\\.exe)?(?:\\s|$)`,
  'i',
);
const pnpmMutationPattern = new RegExp(
  `${commandSegmentStart}(?:pnpm${winExe}\\s+(?:add|update|up|remove|rm|dlx)\\b|pnpx${winExe}\\b)`,
  'i',
);
const pnpmInstallPattern = new RegExp(
  `${commandSegmentStart}pnpm${winExe}\\s+(?:install|i)(?:\\s|$)`,
  'i',
);
const gitCommitPattern = new RegExp(
  `${commandSegmentStart}git${winExe}\\s+commit\\b`,
  'i',
);

function readProperty(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) {
    return undefined;
  }
  return Reflect.get(target, key);
}

function readStringArg(
  args: unknown,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = readProperty(args, key);
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function parsePayload(raw: unknown): PreToolUsePayload {
  const toolCallValue = readProperty(raw, 'toolCall');
  const toolCall: HookToolCall | undefined =
    typeof toolCallValue === 'object' && toolCallValue !== null
      ? {
          name: readProperty(toolCallValue, 'name'),
          args: readProperty(toolCallValue, 'args'),
        }
      : undefined;
  return {
    hookEventName: readProperty(raw, 'hookEventName'),
    ...(toolCall === undefined ? {} : { toolCall }),
  };
}

function evaluateRunCommand(commandLine: string): PreToolUseDecision {
  const trimmed = commandLine.trim();
  if (!trimmed) {
    return { decision: 'allow' };
  }

  if (pythonInstallPattern.test(trimmed)) {
    return {
      decision: 'deny',
      reason:
        'Python package installation is prohibited in this TypeScript repository. Use a Node/TypeScript solution instead.',
    };
  }

  if (foreignPackageManagerPattern.test(trimmed)) {
    return {
      decision: 'deny',
      reason:
        'Use pnpm (not npm, yarn or bun) in JobScout, and confirm dependency changes with the owner first.',
    };
  }

  if (pythonRuntimePattern.test(trimmed)) {
    return {
      decision: 'force_ask',
      reason:
        'Non-JS/TS runtime detected (Python). Prefer Node/TypeScript unless explicitly approved by the owner.',
    };
  }

  const isPnpmInstall =
    pnpmInstallPattern.test(trimmed) && !/--frozen-lockfile\b/i.test(trimmed);
  if (pnpmMutationPattern.test(trimmed) || isPnpmInstall) {
    return {
      decision: 'force_ask',
      reason:
        'Dependency change detected. Confirm built-in alternatives, TypeScript typings, license and footprint with the owner before installing.',
    };
  }

  if (gitCommitPattern.test(trimmed)) {
    return {
      decision: 'force_ask',
      reason:
        'Pre-commit gate: confirm the Pre-commit Code Review prompt from AGENTS.md was completed before running git commit.',
    };
  }

  return { decision: 'allow' };
}

function evaluateFileWrite(filePath: string): PreToolUseDecision {
  const normalized = filePath.replaceAll('\\', '/');
  const baseName = path.posix.basename(normalized).toLowerCase();

  const isEnvSecret =
    (baseName === '.env' || baseName.startsWith('.env.')) &&
    baseName !== '.env.example';
  const isSensitiveTf =
    ((baseName.endsWith('.tfvars') || baseName.endsWith('.tfvars.json')) &&
      !baseName.endsWith('.tfvars.example')) ||
    baseName.endsWith('.tfstate') ||
    baseName.includes('.tfstate.');
  const isPrivateKey = baseName.endsWith('.pem') || baseName.endsWith('.key');
  const isCredentialJson =
    (baseName.startsWith('service-account') ||
      baseName.startsWith('credentials')) &&
    baseName.endsWith('.json');

  if (isEnvSecret || isSensitiveTf || isPrivateKey || isCredentialJson) {
    return {
      decision: 'deny',
      reason:
        'Direct editing of secret, credential, environment, key or Terraform state/tfvars files is prohibited.',
    };
  }

  if (baseName === 'pnpm-lock.yaml') {
    return {
      decision: 'force_ask',
      reason:
        'Direct edit of pnpm-lock.yaml detected. Confirm owner approval for dependency changes.',
    };
  }

  return { decision: 'allow' };
}

export function evaluatePreToolUse(
  payload: PreToolUsePayload,
): PreToolUseDecision {
  const toolName = payload.toolCall?.name;
  if (typeof toolName !== 'string') {
    return { decision: 'allow' };
  }

  if (toolName === 'run_command') {
    const commandLine = readStringArg(payload.toolCall?.args, [
      'CommandLine',
      'commandLine',
    ]);
    return commandLine
      ? evaluateRunCommand(commandLine)
      : { decision: 'allow' };
  }

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const filePath = readStringArg(payload.toolCall?.args, ['Path', 'path']);
    return filePath ? evaluateFileWrite(filePath) : { decision: 'allow' };
  }

  return { decision: 'allow' };
}

if (import.meta.main) {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    console.log(JSON.stringify(evaluatePreToolUse(parsePayload(parsed))));
  } catch {
    // Antigravity workspace hooks fail open on malformed stdin so a broken payload never blocks unrelated tool calls.
    console.log(JSON.stringify({ decision: 'allow' }));
  }
}
