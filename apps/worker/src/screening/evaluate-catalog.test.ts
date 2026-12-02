import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { vacancyObservationSchema } from '@job-scout/core';
import { afterEach, expect, it } from 'vitest';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const parentDirectories: string[] = [];
const MiB = 1024 * 1024;
const selected = [
  ['profile.json', 64 * 1024],
  ['tuning.inputs.json', 4 * MiB],
  ['tuning.scripts.json', 4 * MiB],
  ['tuning.labels.json', 256 * 1024],
  ['tuning.adjudication.json', 256 * 1024],
] as const;
const optional = [
  ['held-out.inputs.json', 4 * MiB],
  ['scope.inputs.json', 4 * MiB],
] as const;

const instrumentation = [
  "import { createRequire, syncBuiltinESMExports, registerHooks } from 'node:module';",
  'const req = createRequire(import.meta.url);',
  'const fs = req("node:fs");',
  'const fsp = req("node:fs/promises");',
  'const { basename, isAbsolute, relative, sep } = req("node:path");',
  'const { fileURLToPath } = req("node:url");',
  'const audit = process.env.TEST_SCREENING_AUDIT;',
  'const catalog = process.env.TEST_SCREENING_CATALOG;',
  'const swapTarget = process.env.TEST_SCREENING_SWAP;',
  'const log = (event) => fs.appendFileSync(audit, JSON.stringify(event) + "\\n");',
  'let swapPending = Boolean(swapTarget);',
  'const map = new Map();',
  'const locate = (value) => {',
  '  if (typeof value === "number") return map.get(value);',
  '  const path = value instanceof URL ? fileURLToPath(value) : String(value);',
  '  const name = relative(catalog, path);',
  '  if (name && !name.startsWith(".." + sep) && name !== ".." && !isAbsolute(name)) return name;',
  '  if (/\\.json$/i.test(basename(path)) && !/(node_modules|package\\.json)/i.test(path)) return "<outside>:" + basename(path);',
  '};',
  'const note = (file, bytes, type) => { if (file) log({ file, bytes, type }); };',
  'const metadata = (file, stat) => {',
  '  if (file && stat?.isFile()) note(file, Number(stat.size), "metadata");',
  '};',
  'for (const name of ["stat", "lstat", "fstat"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (path, ...args) {',
  '    const file = locate(path);',
  '    const callback = args.pop();',
  '    return original.call(this, path, ...args, (error, stat) => {',
  '      if (!error) metadata(file, stat);',
  '      callback(error, stat);',
  '    });',
  '  };',
  '  const syncName = name + "Sync";',
  '  const sync = fs[syncName];',
  '  fs[syncName] = function (path, ...args) {',
  '    const stat = sync.call(this, path, ...args);',
  '    metadata(locate(path), stat);',
  '    return stat;',
  '  };',
  '}',
  'for (const name of ["stat", "lstat"]) {',
  '  const original = fsp[name];',
  '  fsp[name] = async function (path, ...args) {',
  '    const stat = await original.call(this, path, ...args);',
  '    metadata(locate(path), stat);',
  '    return stat;',
  '  };',
  '}',
  'const beforeOpen = (path) => {',
  '  const name = locate(path);',
  '  if (name) note(name, 0, "open");',
  '  if (swapPending && name === swapTarget) {',
  '    swapPending = false;',
  '    const target = req("node:path").join(catalog, swapTarget);',
  '    fs.renameSync(target, target + ".old");',
  '    fs.renameSync(target + ".new", target);',
  '  }',
  '  return name;',
  '};',
  'const bytes = (data) => typeof data === "string" ? Buffer.byteLength(data) : (data?.byteLength ?? 0);',
  'const checkEncoding = (args) => {',
  '  const options = args[0];',
  '  if (typeof options === "string" || options?.encoding) log({ file: "<premature-decode>", bytes: 0, type: "decoding" });',
  '};',
  'const openSync = fs.openSync;',
  'fs.openSync = function (path, ...args) {',
  '  const name = beforeOpen(path);',
  '  const fd = openSync.call(this, path, ...args);',
  '  if (name) map.set(fd, name);',
  '  return fd;',
  '};',
  'const open = fs.open;',
  'fs.open = function (path, ...args) {',
  '  const file = beforeOpen(path);',
  '  const callback = args.pop();',
  '  return open.call(this, path, ...args, (error, fd) => {',
  '    if (!error && file) map.set(fd, file);',
  '    callback(error, fd);',
  '  });',
  '};',
  'for (const name of ["closeSync", "close"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (fd, ...args) { map.delete(fd); return original.call(this, fd, ...args); };',
  '}',
  'for (const name of ["readSync", "readvSync"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (fd, ...args) {',
  '    note(map.get(fd), 0, "read-start");',
  '    const count = original.call(this, fd, ...args);',
  '    note(map.get(fd), count, "content");',
  '    return count;',
  '  };',
  '}',
  'for (const name of ["read", "readv"]) {',
  '  const original = fs[name];',
  '  fs[name] = function (fd, ...args) {',
  '    const file = map.get(fd);',
  '    note(file, 0, "read-start");',
  '    const callback = args.pop();',
  '    return original.call(this, fd, ...args, (error, count, value) => {',
  '      if (!error) note(file, count, "content");',
  '      callback(error, count, value);',
  '    });',
  '  };',
  '}',
  'const readFileSync = fs.readFileSync;',
  'fs.readFileSync = function (path, ...args) {',
  '  const file = locate(path);',
  '  note(file, 0, "read-start");',
  '  if (file) checkEncoding(args);',
  '  const start = fs.readSync;',
  '  let counted = false;',
  '  if (file) fs.readSync = function (...inner) { counted = true; return start.apply(this, inner); };',
  '  try {',
  '    const result = readFileSync.call(this, path, ...args);',
  '    if (!counted) note(file, bytes(result), "content");',
  '    return result;',
  '  } finally { fs.readSync = start; }',
  '};',
  'const fsReadFile = fs.readFile;',
  'fs.readFile = function (path, ...args) {',
  '  const file = locate(path);',
  '  note(file, 0, "read-start");',
  '  const callback = args.pop();',
  '  if (file) checkEncoding(args);',
  '  return fsReadFile.call(this, path, ...args, (error, value) => {',
  '    if (!error) note(file, bytes(value), "content");',
  '    callback(error, value);',
  '  });',
  '};',
  'const originalReadFile = fsp.readFile;',
  'fsp.readFile = async function (path, ...args) {',
  '  const file = locate(path);',
  '  note(file, 0, "read-start");',
  '  if (file) checkEncoding(args);',
  '  const result = await originalReadFile.call(this, path, ...args);',
  '  note(file, bytes(result), "content");',
  '  return result;',
  '};',
  'const fspOpen = fsp.open;',
  'fsp.open = async function (path, ...args) {',
  '  const file = beforeOpen(path);',
  '  const handle = await fspOpen.call(this, path, ...args);',
  '  if (!file) return handle;',
  '  const stat = handle.stat.bind(handle);',
  '  handle.stat = async function (...args) {',
  '    const result = await stat(...args);',
  '    metadata(file, result);',
  '    return result;',
  '  };',
  '  for (const method of ["read", "readv", "readFile"]) {',
  '    const original = handle[method];',
  '    handle[method] = async function (...inputs) {',
  '      note(file, 0, "read-start");',
  '      if (method === "readFile") checkEncoding(inputs);',
  '      const result = await original.apply(this, inputs);',
  '      note(file, result.bytesRead ?? bytes(result), "content");',
  '      return result;',
  '    };',
  '  }',
  '  return handle;',
  '};',
  'const originalStream = fs.createReadStream;',
  'fs.createReadStream = function (path, ...args) {',
  '  const name = locate(path);',
  '  note(name, 0, "read-start");',
  '  const result = originalStream.call(this, path, ...args);',
  '  if (name) {',
  '    result.on("open", (fd) => map.delete(fd));',
  '    result.on("data", (chunk) => note(name, bytes(chunk), "content"));',
  '  }',
  '  return result;',
  '};',
  'const output = new Map();',
  'const observeRejection = (fd, chunk) => {',
  '  const diagnostic = (output.get(fd) ?? "") + String(chunk);',
  '  if (diagnostic.length > 512) { output.delete(fd); return; }',
  '  output.set(fd, diagnostic);',
  '  try {',
  '    const problem = JSON.parse(diagnostic);',
  '    output.delete(fd);',
  '    if (problem?.code === "invalid_catalog" && problem.field === "catalog") {',
  '      note("<terminal-rejection>", 0, "rejected");',
  '    }',
  '  } catch {}',
  '};',
  'for (const stream of [process.stdout, process.stderr]) {',
  '  const write = stream.write;',
  '  stream.write = function (chunk, ...args) {',
  '    observeRejection(stream.fd, chunk);',
  '    return write.call(this, chunk, ...args);',
  '  };',
  '}',
  'for (const name of ["write", "writeSync"]) {',
  '  const write = fs[name];',
  '  fs[name] = function (fd, chunk, ...args) {',
  '    if (fd === 1 || fd === 2) observeRejection(fd, chunk);',
  '    return write.call(this, fd, chunk, ...args);',
  '  };',
  '}',
  'const denied = () => { log({ file: "<network>", bytes: 0, type: "prohibited" }); throw new Error("offline test network guard"); };',
  'globalThis.fetch = denied;',
  'req("node:net").Socket.prototype.connect = denied;',
  'for (const mod of ["node:http", "node:https", "node:dns", "node:dns/promises"]) {',
  '  const api = req(mod);',
  '  for (const method of ["request", "get", "lookup", "resolve"]) if (typeof api[method] === "function") api[method] = denied;',
  '}',
  'registerHooks({ resolve(specifier, context, next) {',
  '  if (/firestore|dotenv|groq-sdk/i.test(specifier) && !specifier.startsWith("node:")) denied();',
  '  return next(specifier, context);',
  '} });',
  'syncBuiltinESMExports();',
].join('\n');

afterEach(() => {
  for (const directory of parentDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function testCatalog() {
  const parent = mkdtempSync(join(tmpdir(), 'jobscout-evaluation-catalog-'));
  parentDirectories.push(parent);
  const root = join(parent, 'workspace');
  const source = join(root, 'apps', 'worker', 'src', 'screening');
  const catalog = join(root, 'fixtures', 'screening');
  const preload = join(parent, 'read-audit.mjs');
  const audit = join(parent, 'read-audit.ndjson');
  mkdirSync(source, { recursive: true });
  mkdirSync(join(root, 'fixtures'), { recursive: true });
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
    const file = join(checkout, 'apps', 'worker', 'src', 'screening', name);
    if (existsSync(file)) {
      copyFileSync(file, join(source, name));
    }
  }
  cpSync(join(checkout, 'fixtures', 'screening'), catalog, { recursive: true });
  symlinkSync(
    join(checkout, 'apps', 'worker', 'node_modules'),
    join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  writeFileSync(preload, instrumentation, 'utf8');
  return {
    parent,
    entry: join(source, 'evaluate-cli.ts'),
    catalog,
    preload,
    audit,
  };
}

interface Visit {
  file: string;
  bytes: number;
  type: string;
}

function exactVisit(value: unknown): Visit {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('file' in value) ||
    typeof value.file !== 'string' ||
    !('type' in value) ||
    typeof value.type !== 'string' ||
    !('bytes' in value) ||
    typeof value.bytes !== 'number'
  ) {
    throw new Error('Invalid controlled content accounting event');
  }
  return { file: value.file, bytes: value.bytes, type: value.type };
}

function launch(
  workspace: ReturnType<typeof testCatalog>,
  args = ['--cohort', 'tuning'],
  swapTarget?: string,
) {
  writeFileSync(workspace.audit, '', 'utf8');
  const { SystemRoot, WINDIR } = process.env;
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=@job-scout/source',
      '--import',
      pathToFileURL(workspace.preload).href,
      workspace.entry,
      ...args,
    ],
    {
      cwd: workspace.parent,
      env: {
        SystemRoot,
        WINDIR,
        TEST_SCREENING_AUDIT: workspace.audit,
        TEST_SCREENING_CATALOG: workspace.catalog,
        TEST_SCREENING_SWAP: swapTarget,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      killSignal: 'SIGKILL',
      maxBuffer: 32 * 1024,
    },
  );
  const events = readFileSync(workspace.audit, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => exactVisit(JSON.parse(line)));
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.stderr + result.stdout).not.toContain(workspace.parent);
  expect(result.stderr + result.stdout).not.toContain(
    'SYNTHETIC_IGNORED_CONTENT',
  );
  return {
    ...result,
    events,
    content: events.filter(({ type }) => type === 'content'),
  };
}

function countBytes(content: readonly Visit[], file: string): number {
  return content
    .filter((event) => event.file === file)
    .reduce((total, event) => total + event.bytes, 0);
}

function pad(file: string, maximumBytes: number): void {
  const unpadded = readFileSync(file);
  const suffix = Buffer.alloc(maximumBytes - unpadded.length, ' ');
  writeFileSync(file, Buffer.concat([unpadded, suffix]));
}

function expectCatalogFault(result: ReturnType<typeof launch>): void {
  expect(result.status).toBe(1);
  expect(result.stdout.trim().split(/\r?\n/u)).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toStrictEqual({
    code: 'invalid_catalog',
    field: 'catalog',
  });
  expect(new TextEncoder().encode(result.stdout).length).toBeLessThanOrEqual(
    512,
  );
  expect(new TextEncoder().encode(result.stderr).length).toBeLessThanOrEqual(
    512,
  );
}

it('enforces fixed fixture containment and finite command accounting', () => {
  const workspace = testCatalog();
  for (const [file, bytes] of [...selected, ...optional]) {
    pad(join(workspace.catalog, file), bytes);
  }
  writeFileSync(
    join(workspace.catalog, 'unrelated.json'),
    'SYNTHETIC_IGNORED_CONTENT',
  );
  const result = launch(workspace);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    complete: true,
    cohort: 'tuning',
  });
  const bounds = new Map<string, number>([...selected, ...optional]);
  for (const event of result.events) {
    expect(bounds.has(event.file), event.file).toBe(true);
  }
  for (const [file, bytes] of selected) {
    expect(countBytes(result.content, file), file).toBe(bytes);
  }
  for (const [file, bytes] of optional) {
    expect([0, bytes], file).toContain(countBytes(result.content, file));
  }
  const bytesRead = result.content.reduce(
    (total, event) => total + event.bytes,
    0,
  );
  const selectedBytes = selected.reduce(
    (total, [file]) => total + countBytes(result.content, file),
    0,
  );
  expect(selectedBytes).toBe(8_978_432);
  expect(bytesRead).toBeLessThanOrEqual(17_367_040);
  const physicalSelectedBound = selected.reduce(
    (total, [, bytes]) => total + bytes + 1,
    0,
  );
  const physicalWholeBound = optional.reduce(
    (total, [, bytes]) => total + bytes + 1,
    physicalSelectedBound,
  );
  expect(physicalSelectedBound).toBe(8_978_437);
  expect(physicalWholeBound).toBe(17_367_047);
  expect(physicalSelectedBound).toBeLessThanOrEqual(9 * MiB);
  expect(physicalWholeBound).toBeLessThanOrEqual(17 * MiB);
}, 20_000);

it.each(selected)(
  'rejects accepted content limit plus one for %s without duplicate or later reads',
  (file, cap) => {
    const workspace = testCatalog();
    pad(join(workspace.catalog, file), cap + 1);
    const result = launch(workspace);
    expectCatalogFault(result);
    expect(countBytes(result.content, file)).toBeLessThanOrEqual(cap + 1);
    const allowed = new Set<string>(
      [...selected, ...optional].map(([name]) => name),
    );
    for (const event of result.events) {
      if (event.type !== 'rejected') {
        expect(allowed.has(event.file), event.file).toBe(true);
      }
    }
    let targetBytes = 0;
    const overflowProbe = result.events.findIndex((event) => {
      if (event.file !== file || event.type !== 'content') {
        return false;
      }
      targetBytes += event.bytes;
      return targetBytes > cap;
    });
    const rejection = result.events.findIndex(
      (event) => event.type === 'rejected',
    );
    const oversizedMetadata = result.events.findLastIndex(
      (event, index) =>
        index < rejection &&
        event.file === file &&
        event.type === 'metadata' &&
        event.bytes > cap,
    );
    const oversizeEvidence =
      overflowProbe >= 0 ? overflowProbe : oversizedMetadata;
    expect(oversizeEvidence).toBeGreaterThanOrEqual(0);
    expect(rejection).toBeGreaterThan(oversizeEvidence);
    // A verified size can precede a bounded probe of the target itself.
    // Peer reads already in flight are distinct from new read attempts.
    expect(
      result.events
        .slice(oversizeEvidence + 1)
        .filter(
          (event) =>
            event.type === 'read-start' &&
            (overflowProbe >= 0 || event.file !== file),
        ),
    ).toEqual([]);
    expect(
      result.events
        .slice(rejection + 1)
        .filter(({ type }) => type === 'read-start' || type === 'content'),
    ).toEqual([]);
    for (const [name, maximum] of [...selected, ...optional]) {
      if (name !== file) {
        expect(countBytes(result.content, name)).toBeLessThanOrEqual(
          statSync(join(workspace.catalog, name)).size,
        );
        expect(countBytes(result.content, name)).toBeLessThanOrEqual(maximum);
      }
    }
  },
  18_000,
);

it.each([
  ['malformed JSON', Buffer.from('{"schemaVersion": 1,')],
  [
    'excessive nesting',
    Buffer.from('['.repeat(50_000) + '0' + ']'.repeat(50_000)),
  ],
  [
    'prototype key',
    Buffer.from('{"schemaVersion":1,"__proto__":{"unsafe":true}}'),
  ],
])('safely rejects %s before oracle reads', (_label, payload) => {
  const workspace = testCatalog();
  writeFileSync(join(workspace.catalog, 'tuning.inputs.json'), payload);
  const result = launch(workspace);
  expectCatalogFault(result);
  expect(countBytes(result.content, 'tuning.labels.json')).toBe(0);
  expect(countBytes(result.content, 'tuning.adjudication.json')).toBe(0);
  expect(result.stderr).toBe('');
});

it('rejects invalid UTF-8 inside an otherwise valid fixed input document', () => {
  const workspace = testCatalog();
  const path = join(workspace.catalog, 'tuning.inputs.json');
  const original = readFileSync(path);
  const marker = Buffer.from('Frontend Engineer');
  const position = original.indexOf(marker);
  expect(position).toBeGreaterThan(0);
  const invalid = Buffer.concat([
    original.subarray(0, position),
    Buffer.from([0xc3, 0x28]),
    original.subarray(position + marker.length),
  ]);
  expect(() => {
    JSON.parse(invalid.toString('utf8'));
  }).not.toThrow();
  writeFileSync(path, invalid);
  const result = launch(workspace);
  expectCatalogFault(result);
  expect(countBytes(result.content, 'tuning.labels.json')).toBe(0);
  expect(countBytes(result.content, 'tuning.adjudication.json')).toBe(0);
});

it('rejects a missing or nonregular fixed file and arbitrary cohort paths', () => {
  const workspace = testCatalog();
  const fixed = join(workspace.catalog, 'profile.json');
  unlinkSync(fixed);
  const missing = launch(workspace);
  expectCatalogFault(missing);
  mkdirSync(fixed);
  const directory = launch(workspace);
  expectCatalogFault(directory);
  expect(countBytes(directory.content, 'profile.json')).toBe(0);
  const arbitrary = launch(workspace, ['--cohort', '../profile.json']);
  expect(arbitrary.status).toBe(1);
  expect(JSON.parse(arbitrary.stdout)).toStrictEqual({
    code: 'invalid_arguments',
    field: 'arguments',
  });
  expect(arbitrary.events).toEqual([]);
  const testOnly = launch(workspace, ['--cohort', 'operational']);
  expect(testOnly.status).toBe(1);
  expect(testOnly.events).toEqual([]);
});

it('refuses a linked catalog directory before content reads', () => {
  const workspace = testCatalog();
  const outside = join(workspace.parent, 'outside-catalog');
  renameSync(workspace.catalog, outside);
  symlinkSync(
    outside,
    workspace.catalog,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const result = launch(workspace);
  expectCatalogFault(result);
  expect(result.content).toEqual([]);
});

it.skipIf(process.platform === 'win32')(
  'refuses a linked fixed file inside the catalog',
  () => {
    const workspace = testCatalog();
    const inside = join(workspace.catalog, 'profile.json');
    const outside = join(workspace.parent, 'external-profile.json');
    renameSync(inside, outside);
    symlinkSync(outside, inside);
    const result = launch(workspace);
    expectCatalogFault(result);
    expect(countBytes(result.content, 'profile.json')).toBe(0);
  },
);

it('rejects a fixed file replaced between verification and open', () => {
  const workspace = testCatalog();
  const target = join(workspace.catalog, 'profile.json');
  copyFileSync(target, target + '.new');
  const result = launch(workspace, undefined, 'profile.json');
  expectCatalogFault(result);
  expect(countBytes(result.content, 'tuning.labels.json')).toBe(0);
  expect(countBytes(result.content, 'tuning.adjudication.json')).toBe(0);
});

it('accepts forty distinct tuning rows and rejects a consistent forty-first row', () => {
  const workspace = testCatalog();
  const path = join(workspace.catalog, 'tuning.inputs.json');
  const original: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (
    typeof original !== 'object' ||
    original === null ||
    !('cases' in original) ||
    !Array.isArray(original.cases)
  ) {
    throw new Error('Missing fixture case list');
  }
  const row: unknown = original.cases[0];
  if (typeof row !== 'object' || row === null || !('vacancy' in row)) {
    throw new Error('Missing fixture input row');
  }
  const vacancy = row.vacancy;
  if (
    typeof vacancy !== 'object' ||
    vacancy === null ||
    !('observation' in vacancy)
  ) {
    throw new Error('Missing fixture observation');
  }
  const observation = vacancyObservationSchema.parse(vacancy.observation);
  const header = {
    schemaVersion: 1,
    cohort: 'tuning',
    revision: 'count-boundary',
  };
  const asOf = '2026-04-04T12:00:00.000Z';
  const description =
    'Role duties and workplace eligibility will be discussed.';
  function writeTuningCases(length: number): void {
    const cases = Array.from({ length }, (_unused, index) => {
      const externalId = String(987600 + index);
      const recordId = createHash('sha256')
        .update(JSON.stringify(['jobicy', externalId]))
        .digest('hex');
      return {
        caseId: 'limit-case-' + String(index),
        statusEligible: true,
        dueAt: asOf,
        eligibleAt: asOf,
        vacancy: {
          revision: 1,
          observation: {
            ...observation,
            identity: { source: 'jobicy', externalId, recordId },
            content: {
              ...observation.content,
              title: 'Software team associate ' + String(index),
              description: {
                coverage: 'full_as_supplied',
                format: 'text',
                original: description,
                text: description,
              },
            },
          },
        },
      };
    });
    const body = JSON.stringify({
      outcome: 'maybe',
      reasons: [
        {
          kind: 'uncertainty',
          directionId: null,
          summary: 'Role details remain unspecified.',
          evidence: [
            { field: 'description', segmentId: 'd-1', quote: description },
          ],
        },
      ],
      technical: [],
      languages: [],
      eligibility: [],
      proposedConflict: null,
    });
    const scripts = cases.map(({ caseId }) => ({
      caseId,
      script: {
        schemaVersion: 1,
        steps: [{ kind: 'text', delayMs: 0, text: body, usage: null }],
      },
    }));
    const labels = cases.map(({ caseId }) => ({
      caseId,
      kind: 'decision',
      outcome: 'maybe',
      critical: false,
      expectedHardRuleId: null,
      measureTechnical: false,
      technical: [],
    }));
    const oracle = cases.map(({ caseId }) => ({
      caseId,
      claims: [],
      languageClaims: [],
      eligibilityClaims: [],
    }));
    writeFileSync(path, JSON.stringify({ ...header, asOf, cases }));
    writeFileSync(
      join(workspace.catalog, 'tuning.scripts.json'),
      JSON.stringify({ ...header, cases: scripts }),
    );
    writeFileSync(
      join(workspace.catalog, 'tuning.labels.json'),
      JSON.stringify({ ...header, cases: labels }),
    );
    writeFileSync(
      join(workspace.catalog, 'tuning.adjudication.json'),
      JSON.stringify({ ...header, cases: oracle }),
    );
  }
  writeTuningCases(40);
  const control = launch(workspace);
  expect(control.status).toBe(0);
  expect(JSON.parse(control.stdout)).toMatchObject({
    complete: true,
    counts: { validCases: 40 },
  });
  writeTuningCases(41);
  const overflow = launch(workspace);
  expectCatalogFault(overflow);
  expect(countBytes(overflow.content, 'tuning.labels.json')).toBe(0);
}, 35_000);
