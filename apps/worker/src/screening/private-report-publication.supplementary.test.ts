import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { publishPrivateReport } from './private-report-publication.ts';
import { epoch } from './test-fixtures/source-ranking/records.ts';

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
