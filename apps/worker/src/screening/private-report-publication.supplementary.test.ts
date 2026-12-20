import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { publishPrivateReport } from './private-report-publication.ts';
import { epoch } from './test-fixtures/source-ranking/records.ts';

it('reconciles an exact linked stage and report after verified lock recovery', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'job-scout-report-recovery-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'reports');
  await mkdir(root, { mode: 0o700 });
  const markdown = '# Synthetic report\n';
  const input = {
    root,
    sessionId: 'interrupted',
    createdAtMs: epoch,
    projection: {
      kind: 'complete',
      generation: 'current',
      markdown,
      byteLength: Buffer.byteLength(markdown),
    } as const,
    limits: { maxCount: 1, maxBytes: Buffer.byteLength(markdown) },
  };
  const effects = {
    now: () => epoch,
    verifyRoot: () => Promise.resolve(true),
    verifyCurrent: () =>
      Promise.resolve({
        kind: 'verified' as const,
        generation: 'current',
        cleanupConfirmed: true,
        purgeSessions: [],
      }),
  };
  const commit = vi.fn(link);
  expect(
    await publishPrivateReport(input, {
      ...effects,
      commitNoReplace: commit,
      remove: () => Promise.reject(new Error('Stopped before stage unlink')),
    }),
  ).toEqual({ kind: 'withheld', reason: 'cleanup' });
  const paths = commit.mock.calls[0];
  if (!paths) {
    throw new Error('Expected the original publication to link both paths');
  }
  const [stage, final] = paths;
  expect((await lstat(stage)).nlink).toBe(2);
  expect((await lstat(final)).nlink).toBe(2);

  // Model the empty lock directory left by process exit. The original
  // invocation has settled, so the test can safely recover that lock.
  const lock = join(root, '.report-publication');
  await mkdir(lock, { mode: 0o700 });
  expect(await publishPrivateReport(input, effects)).toEqual({
    kind: 'withheld',
    reason: 'cleanup',
  });
  expect((await lstat(lock)).isDirectory()).toBe(true);
  await rmdir(lock);

  const extraLink = join(parent, 'unexpected-link');
  await link(final, extraLink);
  expect(await publishPrivateReport(input, effects)).toEqual({
    kind: 'withheld',
    reason: 'cleanup',
  });
  await unlink(extraLink);
  const readPublished = vi.fn(() =>
    Promise.resolve(Buffer.from('# Altered report\n')),
  );
  expect(
    await publishPrivateReport(input, { ...effects, readPublished }),
  ).toEqual({ kind: 'withheld', reason: 'conflict' });
  expect((await lstat(stage)).nlink).toBe(2);
  const remove = vi.fn(() => Promise.resolve());
  expect(await publishPrivateReport(input, { ...effects, remove })).toEqual({
    kind: 'withheld',
    reason: 'cleanup',
  });

  const retryCommit = vi.fn(link);
  expect(
    await publishPrivateReport(input, {
      ...effects,
      commitNoReplace: retryCommit,
    }),
  ).toEqual({
    kind: 'published',
    path: final,
    byteLength: input.projection.byteLength,
  });
  expect(retryCommit).not.toHaveBeenCalled();
  expect((await lstat(final)).nlink).toBe(1);
  expect(await readFile(final, 'utf8')).toBe(markdown);
  expect(await readdir(root)).toHaveLength(1);
});

it('serializes capacity checks and refuses a changed timestamp for an existing session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'job-scout-report-capacity-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const markdown = '# Synthetic report\n';
  const generation = 'current';
  const input = {
    root,
    sessionId: 'original',
    createdAtMs: epoch,
    projection: {
      kind: 'complete',
      generation,
      markdown,
      byteLength: Buffer.byteLength(markdown),
    } as const,
    limits: { maxCount: 1, maxBytes: 256 },
  };
  const effects = {
    now: () => epoch + 1,
    verifyRoot: () => Promise.resolve(true),
    verifyCurrent: () =>
      Promise.resolve({
        kind: 'verified' as const,
        generation,
        cleanupConfirmed: true,
        purgeSessions: [],
      }),
  };
  const staged = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const original = publishPrivateReport(input, {
    ...effects,
    async writeStage(path, bytes) {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      staged.resolve(undefined);
      await resume.promise;
    },
  });
  try {
    await Promise.race([
      staged.promise,
      original.then(() => {
        throw new Error('Expected publication to reach staging');
      }),
    ]);
    expect(
      await publishPrivateReport({ ...input, sessionId: 'other' }, effects),
    ).toEqual({
      kind: 'withheld',
      reason: 'cleanup',
    });
  } finally {
    resume.resolve(undefined);
    await original;
  }
  expect(await original).toMatchObject({ kind: 'published' });
  expect(
    await publishPrivateReport({ ...input, createdAtMs: epoch + 1 }, effects),
  ).toEqual({
    kind: 'withheld',
    reason: 'conflict',
  });
  expect(await readdir(root)).toHaveLength(1);
});
