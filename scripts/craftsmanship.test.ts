import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import * as prettier from 'prettier';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const jsPath = 'scripts/craftsmanship-example.js';
// Existing paths let the TypeScript project service lint in-memory source.
const tsPath = 'scripts/craftsmanship.test.ts';
const tsxPath = 'apps/web/src/app/layout.tsx';
const eslint = new ESLint({ cwd: root });
const typeAwareLintTestOptions = { timeout: 20_000 };
const legacySuppressionTestOptions = { timeout: 30_000 };

const lintMessages = async (source: string, filePath: string) => {
  const [result] = await eslint.lintText(source, {
    filePath,
    warnIgnored: true,
  });
  return result?.messages;
};

const formatterOptions = async (path: string) => {
  const filepath = join(root, path);
  const options = await prettier.resolveConfig(filepath, {
    editorconfig: true,
  });
  return { ...options, filepath };
};

it(
  'rejects missing braces and nested conditional expressions',
  typeAwareLintTestOptions,
  async () => {
    const unbracedBodies = {
      if: 'if (active) console.log(1);',
      else: 'if (active) { console.log(1); } else console.log(2);',
      for: 'for (const value of active) console.log(value);',
      while: 'while (active()) console.log(1);',
      'do while': 'do console.log(1); while (active());',
    };
    const curlyError = [{ ruleId: 'curly', severity: 2 }];

    for (const [statement, body] of Object.entries(unbracedBodies)) {
      const source = `export function report(active) { ${body} }`;
      const messages = await lintMessages(source, jsPath);
      expect.soft(messages, statement).toMatchObject(curlyError);
    }

    const conditionalCases = [
      {
        position: 'branch',
        path: jsPath,
        source: `export const pick = (a, b) => a ? (b ? 1 : 2) : 3;`,
      },
      {
        position: 'condition',
        path: jsPath,
        source: `export const pick = (a, b, c) => (a ? b : c) ? 1 : 2;`,
      },
      {
        position: 'call argument',
        path: tsPath,
        source: `export const pick = (a: boolean, b: boolean) =>
        a ? Math.abs(b ? -1 : -2) : 3;`,
      },
      {
        position: 'JSX',
        path: tsxPath,
        source: `export function Status(a: boolean, b: boolean) {
        return a ? <span>{b ? 'Ready' : 'Waiting'}</span> : null;
      }`,
      },
    ];
    const nestedError = [{ ruleId: 'no-restricted-syntax', severity: 2 }];

    for (const { position, path, source } of conditionalCases) {
      const messages = await lintMessages(source, path);
      expect.soft(messages, position).toMatchObject(nestedError);
    }
  },
);

it('enforces multiline control flow and statement layout', async () => {
  const layouts = [
    {
      name: 'braced if with a simple ternary',
      signature: 'status(active, ready)',
      compressed: `if (active) { return ready ? 'ready' : 'waiting'; }`,
      readable: `  if (active) {
    return ready ? 'ready' : 'waiting';
  }`,
    },
    {
      name: 'try and catch',
      signature: 'parse(source)',
      compressed: 'try { return JSON.parse(source); } catch { return null; }',
      readable: `  try {
    return JSON.parse(source);
  } catch {
    return null;
  }`,
    },
    {
      name: 'adjacent statements',
      signature: 'status()',
      compressed: `const state = 'ready'; return state;`,
      readable: `  const state = 'ready';
  return state;`,
    },
  ];

  const options = await formatterOptions(jsPath);

  for (const { name, signature, compressed, readable } of layouts) {
    const compactSource = `export function ${signature} {
  ${compressed}
}
`;
    const readableSource = `export function ${signature} {
${readable}
}
`;

    const compactPasses = await prettier.check(compactSource, options);
    const readablePasses = await prettier.check(readableSource, options);
    const messages = await lintMessages(readableSource, jsPath);

    expect.soft(compactPasses, name).toBe(false);
    expect.soft(readablePasses, name).toBe(true);
    expect.soft(messages, name).toEqual([]);
  }
});

it('formats new JS TS and TSX paths and preserves non-code formatting', async () => {
  const codeExtensions = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'];

  for (const extension of codeExtensions) {
    const path = `scripts/craftsmanship-example.${extension}`;
    const options = await formatterOptions(path);
    expect.soft(options.printWidth, path).toBe(80);
  }

  const formattingExamples = [
    {
      path: jsPath,
      source: 'export const labels = {\r\n    state: "ready"\r\n}\r\n',
      formatted: "export const labels = {\n  state: 'ready',\n};\n",
    },
    {
      path: 'scripts/craftsmanship-example.ts',
      source: 'export const data = {\r\n    state: "ready"\r\n} as const\r\n',
      formatted: `export const data = {\n  state: 'ready',\n} as const;\n`,
    },
    {
      path: 'apps/web/src/components/craftsmanship-example.tsx',
      source: `export const view = <i title='State'>{"ready"}</i>\r\n`,
      formatted: `export const view = <i title="State">{'ready'}</i>;\n`,
    },
  ];

  for (const { path, source, formatted } of formattingExamples) {
    const options = await formatterOptions(path);
    expect.soft(await prettier.format(source, options), path).toBe(formatted);
  }

  const nonCodePaths = ['README.md', 'package.json', 'pnpm-workspace.yaml'];

  for (const path of nonCodePaths) {
    expect.soft(await formatterOptions(path), path).toMatchObject({
      printWidth: 100,
      singleQuote: true,
      trailingComma: 'all',
      endOfLine: 'lf',
    });
  }
});

it(
  'limits legacy exceptions to the approved test artifacts',
  legacySuppressionTestOptions,
  async () => {
    const legacyPaths = [
      'apps/worker/src/ingestion/http-boundaries.test.ts',
      'apps/worker/src/ingestion/http-tls.test.ts',
      'apps/worker/src/ingestion/http.test.ts',
      'apps/worker/src/worker.test.ts',
      'packages/agent/src/screening-agent.test.ts',
      'packages/core/src/health.test.ts',
      'packages/core/src/ingestion/attempt.test.ts',
      'packages/core/src/runtime-config.test.ts',
      'packages/core/src/screening.test.ts',
      'packages/core/src/synthetic-vacancy.test.ts',
      'packages/firestore/src/emulator.test.ts',
      'packages/firestore/src/firestore.integration.test.ts',
      'scripts/architecture.test.ts',
      'scripts/issue-contract.test.ts',
      'scripts/local-entry.test.ts',
      'scripts/skills.test.ts',
    ];

    for (const path of legacyPaths) {
      expect.soft((await formatterOptions(path)).printWidth, path).toBe(100);
    }

    const otherPaths = [
      tsPath,
      'apps/worker/src/ingestion/http-target.test.ts',
      'apps/worker/src/http.test.ts',
      'apps/worker/src/ingestion/http-target.ts',
      jsPath,
    ];

    for (const path of otherPaths) {
      expect.soft((await formatterOptions(path)).printWidth, path).toBe(80);
    }

    const expectedSuppressions = {
      'apps/worker/src/ingestion/http-boundaries.test.ts': {
        curly: { count: 4 },
      },
      'apps/worker/src/ingestion/http-tls.test.ts': { curly: { count: 11 } },
      'apps/worker/src/ingestion/http.test.ts': { curly: { count: 17 } },
    };
    const manifestName = 'eslint-suppressions.json';
    const suppressionsPath = join(root, manifestName);
    const hasSuppressions = existsSync(suppressionsPath);
    const manifest: unknown = hasSuppressions
      ? JSON.parse(readFileSync(suppressionsPath, 'utf8'))
      : undefined;
    expect.soft(manifest, manifestName).toEqual(expectedSuppressions);

    if (hasSuppressions) {
      // ESLint applies bulk suppressions in the file-mode CLI.
      const require = createRequire(import.meta.url);
      const eslintPackage = require.resolve('eslint/package.json');
      const cli = join(dirname(eslintPackage), 'bin', 'eslint.js');
      const paths = Object.keys(expectedSuppressions);
      const args = [cli, '--max-warnings=0', '--format', 'json', ...paths];
      const result = spawnSync(process.execPath, args, {
        cwd: root,
        encoding: 'utf8',
        timeout: 20_000,
      });

      expect.soft(result.error).toBeUndefined();
      expect.soft(result.status, result.stderr).toBe(0);
      const reports: unknown = JSON.parse(result.stdout || 'null');
      expect.soft(reports).toMatchObject(
        Object.entries(expectedSuppressions).map(([path, { curly }]) => ({
          filePath: join(root, path),
          messages: [],
          suppressedMessages: Array.from({ length: curly.count }, () => ({
            ruleId: 'curly',
            severity: 2,
            suppressions: [{ kind: 'file' }],
          })),
        })),
      );
    }
  },
);

it(
  'preserves existing lint restrictions and accepts formatted valid code',
  typeAwareLintTestOptions,
  async () => {
    const existingRestrictions = [
      {
        path: jsPath,
        source: 'export const matches = (value) => value == 1;',
        ruleId: 'eqeqeq',
      },
      {
        path: tsPath,
        source: 'Promise.resolve(1);',
        ruleId: '@typescript-eslint/no-floating-promises',
      },
      {
        path: tsxPath,
        source: 'export const matches = (value: number) => value == 1;',
        ruleId: 'eqeqeq',
      },
    ];

    for (const { path, source, ruleId } of existingRestrictions) {
      const messages = await lintMessages(source, path);
      expect.soft(messages, path).toMatchObject([{ ruleId, severity: 2 }]);
    }

    const validExamples = [
      {
        path: jsPath,
        source: `export function label(active, ready) {
  if (active) {
    return ready ? 'ready' : 'waiting';
  }

  return 'off';
}
`,
      },
      {
        path: tsPath,
        source: `export const label = (active: boolean): string => {
  const state = active ? 'ready' : 'off';
  return state;
};
`,
      },
      {
        path: tsxPath,
        source: `export function Status({ active }: { active: boolean }) {
  const state = active ? 'ready' : 'off';
  return <span title="State">{state}</span>;
}
`,
      },
    ];

    for (const { path, source } of validExamples) {
      expect.soft(await lintMessages(source, path), path).toEqual([]);
      const options = await formatterOptions(path);
      expect.soft(await prettier.check(source, options), path).toBe(true);
    }
  },
);
