import { describe, expect, it } from 'vitest';
import { evaluatePreToolUse } from './agent-hook-guard.ts';

describe('evaluatePreToolUse', () => {
  it('denies python and non-pnpm package installations', () => {
    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pip install requests' },
        },
      }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'npm install lodash' },
        },
      }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'npm.cmd install lodash' },
        },
      }),
    ).toMatchObject({ decision: 'deny' });
  });

  it('requires confirmation for pnpm dependency mutations, python runtime and git commit', () => {
    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pnpm add zod' },
        },
      }),
    ).toMatchObject({ decision: 'force_ask' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pnpm.cmd add zod' },
        },
      }),
    ).toMatchObject({ decision: 'force_ask' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'python scripts/helper.py' },
        },
      }),
    ).toMatchObject({ decision: 'force_ask' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'git commit -m "chore: update"' },
        },
      }),
    ).toMatchObject({ decision: 'force_ask' });
  });

  it('allows normal pnpm scripts and frozen lockfile installs', () => {
    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pnpm check' },
        },
      }),
    ).toEqual({ decision: 'allow' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'pnpm install --frozen-lockfile' },
        },
      }),
    ).toEqual({ decision: 'allow' });
  });

  it('blocks direct writes to secret and tfvars files while allowing examples', () => {
    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'write_file',
          args: { Path: 'd:\\projects_js\\job-scout\\.env' },
        },
      }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'edit_file',
          args: { Path: 'infra/terraform/prod.tfvars' },
        },
      }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'edit_file',
          args: { Path: 'd:\\projects_js\\job-scout\\.env.example' },
        },
      }),
    ).toEqual({ decision: 'allow' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'write_file',
          args: {
            Path: 'd:\\projects_js\\job-scout\\service-account-prod.json',
          },
        },
      }),
    ).toMatchObject({ decision: 'deny' });

    expect(
      evaluatePreToolUse({
        toolCall: {
          name: 'write_file',
          args: { Path: 'd:\\projects_js\\job-scout\\pnpm-lock.yaml' },
        },
      }),
    ).toMatchObject({ decision: 'force_ask' });
  });
});
