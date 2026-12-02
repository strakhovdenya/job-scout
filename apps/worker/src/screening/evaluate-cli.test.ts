import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const workerEntry = join(
  'apps',
  'worker',
  'src',
  'screening',
  'evaluate-cli.ts',
);
const workspaces: string[] = [];
const credential = 'SYNTHETIC_OFFLINE_CREDENTIAL_123';
const privateMarker = 'SYNTHETIC_PRIVATE_ENV_456';

const preloadSource = [
  "import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';",
  'if (process.argv[1]?.replaceAll("\\\\", "/").endsWith("/screening/evaluate-cli.ts")) {',
  'const req = createRequire(import.meta.url);',
  "const fs = req('node:fs');",
  "const fsPromises = req('node:fs/promises');",
  'const telemetryPath = process.env.TEST_SCREENING_AUDIT;',
  'const auditDescriptor = fs.openSync(telemetryPath, "a");',
  'const auditWrite = fs.writeSync.bind(fs);',
  'const log = (key) => auditWrite(auditDescriptor, JSON.stringify(key) + "\\n");',
  'process.on("exit", () => fs.closeSync(auditDescriptor));',
  "const bad = (type) => { log(type); throw new Error('test instrumented prohibited effect'); };",
  "const { basename, isAbsolute, relative, sep } = req('node:path');",
  "const { fileURLToPath } = req('node:url');",
  'const catalog = process.env.TEST_SCREENING_CATALOG;',
  'const catalogDescriptors = new Set();',
  'const catalogHandles = new WeakSet();',
  'const catalogPath = (value) => {',
  '  if (typeof value === "number") return catalogDescriptors.has(value);',
  '  if (catalogHandles.has(value)) return true;',
  '  const path = value instanceof URL ? fileURLToPath(value) : String(value);',
  '  const name = relative(catalog, path);',
  '  return (name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name)) ||',
  '    ["secret-file.json", "alt-catalog.json"].includes(basename(path));',
  '};',
  'const catalogRead = (value) => { if (catalogPath(value)) log("catalog-content-read"); };',
  'const inspect = (p) => {',
  '  if (typeof p === "number") return;',
  '  const value = typeof p === "object" && p?.href ? p.pathname : String(p);',
  '  if (/^\\.env(?:$|\\.)/i.test(basename(value))) bad("dotenv");',
  '  if (/private-profile\\.json$/i.test(value)) bad("private-profile");',
  '};',
  'for (const name of ["readFile", "readFileSync", "createReadStream", "read", "readSync", "readv", "readvSync"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (p, ...args) { inspect(p); catalogRead(p); return original.call(this, p, ...args); };',
  '}',
  'const openSync = fs.openSync;',
  'fs.openSync = function (p, ...args) {',
  '  inspect(p);',
  '  const descriptor = openSync.call(this, p, ...args);',
  '  if (catalogPath(p)) catalogDescriptors.add(descriptor);',
  '  return descriptor;',
  '};',
  'const open = fs.open;',
  'fs.open = function (p, ...args) {',
  '  inspect(p);',
  '  const callback = args.pop();',
  '  return open.call(this, p, ...args, (error, descriptor) => {',
  '    if (!error && catalogPath(p)) catalogDescriptors.add(descriptor);',
  '    callback(error, descriptor);',
  '  });',
  '};',
  'for (const name of ["close", "closeSync"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (descriptor, ...args) {',
  '    catalogDescriptors.delete(descriptor);',
  '    return original.call(this, descriptor, ...args);',
  '  };',
  '}',
  'const readFile = fsPromises.readFile;',
  'fsPromises.readFile = function (p, ...args) { inspect(p); catalogRead(p); return readFile.call(this, p, ...args); };',
  'const openHandle = fsPromises.open;',
  'fsPromises.open = async function (p, ...args) {',
  '  inspect(p);',
  '  const handle = await openHandle.call(this, p, ...args);',
  '  if (catalogPath(p)) {',
  '    catalogHandles.add(handle);',
  '    for (const name of ["readFile", "read", "readv", "createReadStream", "readableWebStream"]) {',
  '      const original = handle[name];',
  '      handle[name] = function (...inputs) { catalogRead(p); return original.apply(this, inputs); };',
  '    }',
  '  }',
  '  return handle;',
  '};',
  'process.loadEnvFile = () => bad("dotenv");',
  'for (const name of ["write", "writeSync", "writeFile", "writeFileSync", "appendFile", "appendFileSync", "rename", "renameSync", "unlink", "unlinkSync", "createWriteStream"]) {',
  '  fs[name] = () => bad("filesystem-mutation");',
  '  if (name in fsPromises) fsPromises[name] = () => bad("filesystem-mutation");',
  '}',
  'globalThis.fetch = () => bad("fetch");',
  'for (const [module, methods] of [',
  '  ["node:dns", ["lookup", "resolve", "resolve4", "resolve6"]],',
  '  ["node:dns/promises", ["lookup", "resolve", "resolve4", "resolve6"]],',
  '  ["node:http", ["get", "request"]], ["node:https", ["get", "request"]],',
  '  ["node:net", ["connect", "createConnection"]], ["node:tls", ["connect"]],',
  '  ["node:dgram", ["createSocket"]],',
  '  ["node:child_process", ["spawn", "spawnSync", "exec", "execFile", "execFileSync", "execSync", "fork"]],',
  ']) {',
  '  const api = req(module);',
  '  for (const method of methods) api[method] = () => bad(module + "." + method);',
  '}',
  'req("node:net").Socket.prototype.connect = () => bad("socket.connect");',
  'let agentObserved = false;',
  'const providerModules = new Set();',
  'const providerGuard = Symbol.for("jobscout-test-provider-construction");',
  'globalThis[providerGuard] = () => bad("provider-construction");',
  'registerHooks({ resolve(specifier, context, next) {',
  '  if (/firestore|dotenv|groq-sdk/i.test(specifier) && !specifier.startsWith("node:")) bad("prohibited-module");',
  '  if (!agentObserved && (specifier === "@job-scout/agent" || specifier === "@google/adk")) {',
  '    agentObserved = true;',
  '    log({ importedAgentWithEnv: Object.keys(process.env).sort() });',
  '  }',
  '  const loaded = next(specifier, context);',
  '  if (specifier === "@google/genai") providerModules.add(loaded.url);',
  '  return loaded;',
  '}, load(url, context, next) {',
  '  if (url.startsWith("file:")) catalogRead(new URL(url));',
  '  const loaded = next(url, context);',
  '  if (!providerModules.has(url)) return loaded;',
  '  const code = typeof loaded.source === "string" ? loaded.source : fs.readFileSync(new URL(url), "utf8");',
  '  const guard = " globalThis[Symbol.for(" + JSON.stringify(Symbol.keyFor(providerGuard)) + ")]();";',
  '  const guarded = code.replace(/(class GoogleGenAI\\s*\\{[\\s\\S]*?\\bconstructor\\([^)]*\\)\\s*\\{)/, (match) => match + guard);',
  '  if (guarded === code) bad("provider-audit-unavailable");',
  '  return { ...loaded, source: guarded };',
  '} });',
  'const mode = process.env.TEST_SCREENING_OUTPUT_MODE;',
  'if (mode === "broken") process.stdout.write = () => { throw new Error("SYNTHETIC_STDOUT_FAILURE"); };',
  'if (mode === "SIGINT" || mode === "SIGTERM") {',
  '  const write = process.stdout.write;',
  '  process.stdout.write = function (...args) {',
  '    process.stdout.write = write;',
  '    process.emit(mode, mode);',
  '    return write.apply(this, args);',
  '  };',
  '}',
  'syncBuiltinESMExports();',
  '}',
].join('\n');

afterEach(() => {
  for (const folder of workspaces.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'jobscout-evaluation-cli-'));
  workspaces.push(folder);
  return folder;
}

function isolatedSourceTree(folder: string): string {
  const root = join(folder, 'source-checkout');
  const source = join(root, 'apps', 'worker', 'src', 'screening');
  mkdirSync(source, { recursive: true });
  mkdirSync(join(root, 'fixtures'), { recursive: true });
  cpSync(
    join(checkout, 'fixtures', 'screening'),
    join(root, 'fixtures', 'screening'),
    { recursive: true },
  );
  copyFileSync(join(checkout, 'package.json'), join(root, 'package.json'));
  copyFileSync(
    join(checkout, 'apps', 'worker', 'package.json'),
    join(root, 'apps', 'worker', 'package.json'),
  );
  for (const name of [
    'evaluate-cli.ts',
    'evaluate.ts',
    'evaluate-catalog.ts',
    'evaluation-catalog-contracts.ts',
    'evaluation-result-contracts.ts',
    'evaluation-execution.ts',
    'evaluation-scoring.ts',
  ]) {
    const original = join(checkout, 'apps', 'worker', 'src', 'screening', name);
    if (existsSync(original)) {
      copyFileSync(original, join(source, name));
    }
  }
  symlinkSync(
    join(checkout, 'apps', 'worker', 'node_modules'),
    join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return root;
}

function isolatedEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'Path',
    'PATH',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'USERPROFILE',
    'HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'COREPACK_HOME',
  ]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}

function launch(
  folder: string,
  args: readonly string[],
  options: {
    root?: string;
    env?: NodeJS.ProcessEnv;
    outputFault?: string;
  } = {},
) {
  const preload = join(folder, 'offline-preload.mjs');
  const audit = join(folder, 'offline-audit.ndjson');
  const privateEnv = join(folder, '.env');
  const privateProfile = join(folder, 'private-profile.json');
  writeFileSync(preload, preloadSource, 'utf8');
  writeFileSync(audit, '', 'utf8');
  writeFileSync(
    privateEnv,
    'JOBSCOUT_SCREENING_MODEL=' + privateMarker + '\n',
    'utf8',
  );
  writeFileSync(privateProfile, '"' + privateMarker + '"', 'utf8');
  writeFileSync(join(folder, 'alt-catalog.json'), '{}', 'utf8');
  const processResult = spawnSync(
    process.execPath,
    [
      '--conditions=@job-scout/source',
      '--import',
      pathToFileURL(preload).href,
      join(options.root ?? checkout, workerEntry),
      ...args,
    ],
    {
      cwd: folder,
      env: isolatedEnvironment({
        TEST_SCREENING_AUDIT: audit,
        TEST_SCREENING_CATALOG: join(
          options.root ?? checkout,
          'fixtures',
          'screening',
        ),
        TEST_SCREENING_OUTPUT_MODE: options.outputFault,
        GOOGLE_API_KEY: credential,
        GEMINI_API_KEY: credential,
        GROQ_API_KEY: credential,
        CLOUDFLARE_API_TOKEN: credential,
        GOOGLE_APPLICATION_CREDENTIALS: privateProfile,
        JOBSCOUT_CANDIDATE_PROFILE_PATH: privateProfile,
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://telemetry.example/never',
        OTEL_SDK_DISABLED: 'false',
        FIRESTORE_EMULATOR_HOST: 'external.example:8181',
        ...options.env,
      }),
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      maxBuffer: 32 * 1024,
      windowsHide: true,
    },
  );
  expect(processResult.error).toBeUndefined();
  expect(processResult.signal).toBeNull();
  expect(processResult.stderr + processResult.stdout).not.toContain(credential);
  expect(processResult.stderr + processResult.stdout).not.toContain(
    privateMarker,
  );
  expect(processResult.stderr + processResult.stdout).not.toContain(
    'telemetry.example',
  );
  expect(processResult.stderr + processResult.stdout).not.toContain('\x1b');
  expect(processResult.stderr + processResult.stdout).not.toMatch(
    /[\u202a-\u202e\u2066-\u2069]/u,
  );
  return { ...processResult, ...auditEffects(audit) };
}

function auditEffects(path: string) {
  const entries = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line));
  return {
    effects: entries.filter((entry) => entry !== 'catalog-content-read'),
    catalogReads: entries.filter((entry) => entry === 'catalog-content-read'),
  };
}

function jsonLine(text: string, maximumBytes: number): unknown {
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
    maximumBytes,
  );
  expect(text.trim().split(/\r?\n/u)).toHaveLength(1);
  return JSON.parse(text);
}

it('runs only the bounded source-mode offline catalog through the process entry', () => {
  const direct = launch(tempFolder(), ['--cohort', 'held-out']);
  expect(direct.status).toBe(0);
  expect(jsonLine(direct.stdout, 16 * 1024)).toMatchObject({
    schemaVersion: 1,
    mode: 'offline_scripted',
    cohort: 'held-out',
    model: 'jobscout-scripted-v1',
    complete: true,
    counts: {
      validCases: 60,
      acceptedDecisions: 60,
      modelCalls: 60,
      scriptStarts: 60,
    },
  });
  expect(direct.stderr).toBe('');
  expect(direct.effects).toHaveLength(1);
  expect(direct.catalogReads.length).toBeGreaterThan(0);
  const entry = direct.effects[0];
  if (
    typeof entry !== 'object' ||
    entry === null ||
    !('importedAgentWithEnv' in entry) ||
    !Array.isArray(entry.importedAgentWithEnv)
  ) {
    throw new Error('Missing audit of isolated Agent import');
  }
  const normalizedKeys: unknown[] = entry.importedAgentWithEnv;
  expect(
    normalizedKeys.every(
      (key) =>
        typeof key === 'string' &&
        ['SYSTEMROOT', 'WINDIR'].includes(key.toUpperCase()),
    ),
  ).toBe(true);
  const folder = tempFolder();
  const preload = join(folder, 'offline-preload.mjs');
  const audit = join(folder, 'offline-audit.ndjson');
  writeFileSync(preload, preloadSource, 'utf8');
  writeFileSync(audit, '', 'utf8');
  const slash = spawnSync('pnpm', ['eval:screening', '--cohort', 'held-out'], {
    cwd: checkout,
    env: isolatedEnvironment({
      TEST_SCREENING_AUDIT: audit,
      TEST_SCREENING_CATALOG: join(checkout, 'fixtures', 'screening'),
      NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
      COREPACK_ENABLE_NETWORK: '0',
      PNPM_CONFIG_OFFLINE: 'true',
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
      GOOGLE_API_KEY: credential,
    }),
    shell: process.platform === 'win32',
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024,
    windowsHide: true,
  });
  expect(slash.error).toBeUndefined();
  expect(slash.status).toBe(0);
  expect(slash.stdout + slash.stderr).not.toContain(credential);
  const rootAudit = auditEffects(audit);
  expect(rootAudit.effects).toHaveLength(1);
  expect(rootAudit.catalogReads.length).toBeGreaterThan(0);
  const json = slash.stdout
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('{'));
  expect(json).toHaveLength(1);
  expect(jsonLine(json.join('\n'), 16 * 1024)).toEqual(
    jsonLine(direct.stdout, 16 * 1024),
  );
}, 35_000);

it('isolates inherited settings and refuses real capabilities before effects', () => {
  const folder = tempFolder();
  const valid = launch(folder, ['--cohort', 'tuning'], {
    env: { JOBSCOUT_ENV: 'test', JOBSCOUT_PROVIDER_MODE: 'offline' },
  });
  const forbidden: { env: NodeJS.ProcessEnv; code: string }[] = [
    { env: { JOBSCOUT_ENV: 'production' }, code: 'invalid_environment' },
    { env: { NODE_ENV: 'production' }, code: 'invalid_environment' },
    {
      env: { JOBSCOUT_PROVIDER_MODE: 'live_integration' },
      code: 'invalid_environment',
    },
    {
      env: { JOBSCOUT_PROVIDER_MODE: 'live_sources' },
      code: 'invalid_environment',
    },
    {
      env: { JOBSCOUT_PROVIDER_MODE: credential },
      code: 'invalid_environment',
    },
    { env: { JOBSCOUT_SCREENING_MODEL: '' }, code: 'invalid_environment' },
    {
      env: { JOBSCOUT_SCREENING_MODEL: credential },
      code: 'invalid_environment',
    },
  ];
  if (process.platform === 'win32') {
    forbidden.push({
      env: { jobscout_screening_model: '' },
      code: 'invalid_environment',
    });
  }
  const invalidArguments = [
    [],
    ['--cohort'],
    ['--cohort', 'operational'],
    ['--cohort', '../secret-file.json'],
    ['--cohort=tuning'],
    ['--cohort', 'tuning', '--catalog', 'private-profile.json'],
    ['--cohort', 'tuning', '--catalog', 'alt-catalog.json'],
    ['--cohort', 'tuning', '--cohort', 'scope'],
  ];
  const envFailures = forbidden.map((config) => ({
    failure: launch(folder, ['--cohort', 'tuning'], config),
    code: config.code,
  }));
  const argFailures = invalidArguments.map((args) => launch(folder, args));
  for (const failure of [
    ...envFailures.map(({ failure }) => failure),
    ...argFailures,
  ]) {
    expect(failure.catalogReads).toEqual([]);
    expect(failure.effects).toEqual([]);
    expect(failure.status).toBe(1);
  }
  for (const { failure, code } of envFailures) {
    expect(jsonLine(failure.stdout, 512)).toStrictEqual({
      code,
      field: 'environment',
    });
    expect(failure.stderr).toBe('');
  }
  for (const failure of argFailures) {
    expect(jsonLine(failure.stdout, 512)).toStrictEqual({
      code: 'invalid_arguments',
      field: 'arguments',
    });
  }
  expect(valid.status).toBe(0);
  expect(jsonLine(valid.stdout, 16 * 1024)).toMatchObject({
    complete: true,
    cohort: 'tuning',
    counts: { acceptedDecisions: 4, modelCalls: 4, scriptStarts: 4 },
  });
  expect(valid.effects).toHaveLength(1);
  expect(valid.catalogReads.length).toBeGreaterThan(0);
}, 30_000);

it.each([
  'scope classification',
  'scope proof rule',
  'false exclusion of a decision-reference row',
])('returns exit two after a fully processed %s mismatch', (mode) => {
  const folder = tempFolder();
  const root = isolatedSourceTree(folder);
  const cohort =
    mode === 'false exclusion of a decision-reference row' ? 'tuning' : 'scope';
  const labelsPath = join(
    root,
    'fixtures',
    'screening',
    cohort + '.labels.json',
  );
  const original: unknown = JSON.parse(readFileSync(labelsPath, 'utf8'));
  if (
    typeof original !== 'object' ||
    original === null ||
    !('cases' in original) ||
    !Array.isArray(original.cases)
  ) {
    throw new Error('Missing synthetic reference rows');
  }
  const rows: unknown[] = original.cases;
  if (mode === 'scope classification' || mode === 'scope proof rule') {
    original.cases = rows.map((row) => {
      if (
        typeof row !== 'object' ||
        row === null ||
        !('caseId' in row) ||
        row.caseId !== 'scope-driver'
      ) {
        return row;
      }
      if (mode === 'scope classification') {
        return {
          caseId: row.caseId,
          kind: 'reference_reviewable',
          critical: true,
        };
      }
      return {
        caseId: row.caseId,
        kind: 'reference_out_of_scope',
        rule: 'accounting_duties',
      };
    });
  } else {
    const inputsPath = join(
      root,
      'fixtures',
      'screening',
      'tuning.inputs.json',
    );
    const inputs: unknown = JSON.parse(readFileSync(inputsPath, 'utf8'));
    const scope: unknown = JSON.parse(
      readFileSync(
        join(root, 'fixtures', 'screening', 'scope.inputs.json'),
        'utf8',
      ),
    );
    if (
      typeof inputs !== 'object' ||
      inputs === null ||
      !('cases' in inputs) ||
      !Array.isArray(inputs.cases) ||
      typeof scope !== 'object' ||
      scope === null ||
      !('cases' in scope) ||
      !Array.isArray(scope.cases)
    ) {
      throw new Error('Missing synthetic input rows');
    }
    const driver: unknown = scope.cases[1];
    if (
      typeof driver !== 'object' ||
      driver === null ||
      !('vacancy' in driver)
    ) {
      throw new Error('Missing synthetic driver');
    }
    const cases: unknown[] = inputs.cases;
    inputs.cases = cases.map((row) => {
      if (
        typeof row !== 'object' ||
        row === null ||
        !('caseId' in row) ||
        row.caseId !== 'tune-ambiguous'
      ) {
        return row;
      }
      return { ...row, vacancy: driver.vacancy };
    });
    // Keep other cohorts independent when the process elects to check cross-cohort inputs.
    scope.cases = scope.cases.filter((_row, index) => index !== 1);
    writeFileSync(
      join(root, 'fixtures', 'screening', 'scope.inputs.json'),
      JSON.stringify(scope),
    );
    writeFileSync(inputsPath, JSON.stringify(inputs));
  }
  writeFileSync(labelsPath, JSON.stringify(original));
  const result = launch(folder, ['--cohort', cohort], { root });
  expect(result.status).toBe(2);
  expect(jsonLine(result.stdout, 16 * 1024)).toMatchObject({
    complete: false,
    counts: {
      pending: 0,
      deferred: 0,
      refused: 0,
      failed: 0,
      missing: 0,
      unsupportedDefinitiveExclusions: 1,
    },
  });
  expect(result.stderr).toBe('');
});

it('handles bounded report emission failure and signal precedence safely', () => {
  const folder = tempFolder();
  const noOutput = launch(folder, ['--cohort', 'tuning'], {
    outputFault: 'broken',
  });
  expect(noOutput.status).toBe(1);
  expect(noOutput.stdout).toBe('');
  expect(noOutput.stderr).not.toContain('SYNTHETIC_STDOUT_FAILURE');
  expect(new TextEncoder().encode(noOutput.stderr).length).toBeLessThanOrEqual(
    512,
  );
  for (const [signal, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    const outcome = launch(folder, ['--cohort', 'tuning'], {
      outputFault: signal,
    });
    expect(outcome.status).toBe(status);
    expect(jsonLine(outcome.stdout, 16 * 1024)).toMatchObject({
      counts: { validCases: 4 },
    });
  }
}, 15_000);
