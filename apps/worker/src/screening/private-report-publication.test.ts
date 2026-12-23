import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { screeningLimits } from '@job-scout/core';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  publishPrivateReport,
  type ReportPublicationEffects,
} from './private-report-publication.ts';
import {
  projectPrivateReport,
  type ReportProjection,
} from './private-report.ts';
import { epoch, hour, runId } from './test-fixtures/source-ranking/records.ts';

const markdown = '# Private synthetic report\n\nSynthetic résumé fixture.\n';
const generation = 'synthetic-current-generation';
const complete = {
  kind: 'complete',
  markdown,
  generation,
  byteLength: Buffer.byteLength(markdown),
} satisfies ReportProjection;

async function privateFixture() {
  const parent = await mkdtemp(join(tmpdir(), 'job-scout-private-report-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'owner-private');
  await mkdir(root, { mode: 0o700 });
  const control = {
    now: epoch,
    private: true,
    verification: {
      kind: 'verified',
      generation,
      cleanupConfirmed: true,
      purgeSessions: [],
    } as Awaited<ReturnType<ReportPublicationEffects['verifyCurrent']>>,
  };
  const verifyCurrent = vi.fn(() => Promise.resolve(control.verification));
  const commitNoReplace = vi.fn(link);
  const effects: ReportPublicationEffects = {
    now: () => control.now,
    verifyRoot: (target) => Promise.resolve(target === root && control.private),
    verifyCurrent,
    writeStage: (path, bytes) =>
      writeFile(path, bytes, { mode: 0o600, flag: 'wx' }),
    commitNoReplace,
    readPublished: readFile,
    remove: unlink,
  };
  const input = {
    root,
    sessionId: 'private-report-session-one',
    createdAtMs: epoch,
    projection: complete,
    limits: { maxCount: 6, maxBytes: 16_384 },
  };
  const publish = (
    patch: Partial<Parameters<typeof publishPrivateReport>[0]> = {},
    faults: Partial<ReportPublicationEffects> = {},
  ) => publishPrivateReport({ ...input, ...patch }, { ...effects, ...faults });
  async function files() {
    return (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  }
  return {
    parent,
    root,
    control,
    verifyCurrent,
    commitNoReplace,
    publish,
    files,
  };
}

async function published(
  result: Awaited<ReturnType<typeof publishPrivateReport>>,
  value = complete,
) {
  expect(result.kind).toBe('published');
  if (result.kind !== 'published') {
    throw new Error('Expected publication');
  }
  expect(result.byteLength).toBe(value.byteLength);
  expect(await readFile(result.path)).toEqual(
    Buffer.from(value.markdown, 'utf8'),
  );
  return result.path;
}

it('publishes only a complete currently authorized private snapshot', async () => {
  const fixture = await privateFixture();
  const durable = join(fixture.parent, 'synthetic-admitted-record.txt');
  await writeFile(durable, 'Permitted durable progress', { mode: 0o600 });

  const staged = Promise.withResolvers<string>();
  const release = Promise.withResolvers<undefined>();
  const publication = fixture.publish(
    {},
    {
      writeStage: async (path, bytes) => {
        await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
        staged.resolve(path);
        await release.promise;
      },
    },
  );
  let earlyReads = 0;
  try {
    const stage = await Promise.race([
      staged.promise,
      publication.then(() => {
        throw new Error(
          'Publication completed before reaching private staging',
        );
      }),
    ]);
    expect(await readFile(stage)).toEqual(Buffer.from(complete.markdown));
    expect(await fixture.files()).toEqual([stage]);
    earlyReads = fixture.verifyCurrent.mock.calls.length;
    expect(earlyReads).toBeGreaterThan(0);
    expect(fixture.commitNoReplace).not.toHaveBeenCalled();
  } finally {
    fixture.control.verification = { kind: 'unverified' };
    release.resolve(undefined);
    await publication;
  }
  expect(await publication).toMatchObject({
    kind: 'withheld',
    reason: 'authority',
  });
  expect(fixture.verifyCurrent.mock.calls.length).toBeGreaterThan(earlyReads);
  expect(fixture.commitNoReplace).not.toHaveBeenCalled();
  expect(await fixture.files()).toEqual([]);
  expect(await readFile(durable, 'utf8')).toBe('Permitted durable progress');

  fixture.control.verification = {
    kind: 'verified',
    generation,
    cleanupConfirmed: false,
    purgeSessions: [],
  };
  expect(await fixture.publish()).toMatchObject({
    kind: 'withheld',
    reason: 'cleanup',
  });
  expect(await fixture.files()).toEqual([]);
  expect(await readFile(durable, 'utf8')).toBe('Permitted durable progress');

  fixture.control.verification = {
    kind: 'verified',
    generation,
    cleanupConfirmed: true,
    purgeSessions: [],
  };
  for (const kind of ['incomplete', 'unverified'] as const) {
    const projection = projectPrivateReport({
      view: { kind },
      runId,
      createdAtMs: epoch,
    });
    expect(projection).toEqual({ kind });
    expect(await fixture.publish({ projection })).toMatchObject({
      kind: 'withheld',
      reason: 'incomplete',
    });
  }
  fixture.control.private = false;
  expect(await fixture.publish()).toMatchObject({
    kind: 'withheld',
    reason: 'privacy',
  });
  fixture.control.private = true;
  const redirected = join(fixture.parent, 'redirected');
  await symlink(
    fixture.root,
    redirected,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  expect(
    await fixture.publish(
      { root: redirected },
      { verifyRoot: () => Promise.resolve(true) },
    ),
  ).toMatchObject({ kind: 'withheld', reason: 'privacy' });
  expect(await fixture.files()).toEqual([]);

  const projection = projectPrivateReport({
    view: {
      kind: 'complete',
      generation,
      entries: [],
      scope: 'Verified empty fixture admission',
      omitted: 0,
    },
    runId,
    createdAtMs: epoch,
  });
  expect(projection.kind).toBe('complete');
  if (projection.kind !== 'complete') {
    throw new Error('A verified empty admitted view must be reportable');
  }
  expect(projection.markdown).toContain('Verified empty fixture admission');
  fixture.verifyCurrent.mockClear();
  const path = await published(
    await fixture.publish(
      { projection },
      {
        commitNoReplace: async (stage, final) => {
          expect(fixture.verifyCurrent).toHaveBeenCalled();
          expect(await readFile(stage)).toEqual(
            Buffer.from(projection.markdown),
          );
          const stageRelative = relative(fixture.root, stage);
          expect(stageRelative).not.toMatch(/^\.\./u);
          expect(isAbsolute(stageRelative)).toBe(false);
          expect((await lstat(stage)).isFile()).toBe(true);
          expect(await fixture.files()).toEqual([stage]);
          if (process.platform !== 'win32') {
            expect((await lstat(stage)).mode & 0o077).toBe(0);
          }
          await link(stage, final);
        },
      },
    ),
    projection,
  );
  expect(await fixture.files()).toEqual([path]);
  expect(relative(fixture.root, path)).not.toMatch(/^\.\./u);
  expect(dirname(path)).toBe(fixture.root);
  expect(basename(path)).toMatch(/^[a-z0-9._-]+\.md$/iu);
  expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
});

it('reconciles interrupted publication without overwriting or duplicating reports', async () => {
  const fixture = await privateFixture();
  const exactRead = vi.fn((path: string) => readFile(path));
  const result = await fixture.publish(
    {},
    {
      commitNoReplace: async (stage, final) => {
        await link(stage, final);
        throw new Error('Synthetic loss of acknowledgement after commit');
      },
      readPublished: exactRead,
    },
  );
  const firstPath = await published(result);
  expect(exactRead).toHaveBeenCalledWith(firstPath);
  expect(await published(await fixture.publish())).toBe(firstPath);
  expect(await fixture.files()).toEqual([firstPath]);

  const conflicting = Buffer.from(markdown.replace('fixture', 'changed'));
  await writeFile(firstPath, conflicting);
  expect(await fixture.publish()).toMatchObject({
    kind: 'withheld',
    reason: 'conflict',
  });
  expect(await readFile(firstPath)).toEqual(conflicting);
  expect(await fixture.files()).toEqual([firstPath]);
  await writeFile(firstPath, markdown);

  expect(
    await fixture.publish(
      {},
      {
        readPublished: () =>
          Promise.resolve(Buffer.from(markdown.replace('fixture', 'changed'))),
      },
    ),
  ).toMatchObject({ kind: 'withheld', reason: 'conflict' });
  expect(
    await fixture.publish(
      {},
      {
        readPublished: () =>
          Promise.reject(new Error('Synthetic uncertain readback')),
      },
    ),
  ).toMatchObject({ kind: 'withheld', reason: 'readback' });
  expect(await readFile(firstPath, 'utf8')).toBe(markdown);
  expect(await fixture.files()).toEqual([firstPath]);

  fixture.control.verification = {
    kind: 'verified',
    generation: 'new-generation',
    cleanupConfirmed: true,
    purgeSessions: [],
  };
  expect(await fixture.publish()).toMatchObject({
    kind: 'withheld',
    reason: 'authority',
  });
  expect(await fixture.files()).toEqual([firstPath]);
});

it('enforces report retention and withholds output when cleanup or capacity is unverified', async () => {
  const fixture = await privateFixture();
  const firstPath = await published(await fixture.publish());
  fixture.control.now = epoch + 72 * hour - 1;
  const second = {
    sessionId: 'private-report-session-two',
    createdAtMs: fixture.control.now,
  };
  const secondPath = await published(await fixture.publish(second));
  expect(await fixture.files()).toEqual([firstPath, secondPath].sort());

  const third = {
    sessionId: 'private-report-session-three',
    createdAtMs: epoch + 72 * hour,
  };
  fixture.control.now = third.createdAtMs;
  const blockedRemoval = vi.fn(() =>
    Promise.reject(new Error('Synthetic denied removal')),
  );
  expect(
    await fixture.publish(third, { remove: blockedRemoval }),
  ).toMatchObject({ kind: 'withheld', reason: 'cleanup' });
  expect(blockedRemoval).toHaveBeenCalledWith(firstPath);
  expect(await fixture.files()).toEqual([firstPath, secondPath].sort());

  expect(
    await fixture.publish(third, { remove: () => Promise.resolve() }),
  ).toMatchObject({ kind: 'withheld', reason: 'cleanup' });
  expect(await fixture.files()).toEqual([firstPath, secondPath].sort());

  const thirdPath = await published(await fixture.publish(third));
  expect(await fixture.files()).toEqual([secondPath, thirdPath].sort());

  const fourth = {
    sessionId: 'private-report-session-four',
    createdAtMs: fixture.control.now,
  };
  for (const limits of [
    { maxCount: 2, maxBytes: 16_384 },
    { maxCount: 6, maxBytes: complete.byteLength * 3 - 1 },
  ]) {
    expect(await fixture.publish({ ...fourth, limits })).toMatchObject({
      kind: 'withheld',
      reason: 'capacity',
    });
    expect(await fixture.files()).toEqual([secondPath, thirdPath].sort());
  }
  const empty = await privateFixture();
  expect(
    await empty.publish({
      limits: { maxCount: 6, maxBytes: complete.byteLength - 1 },
    }),
  ).toMatchObject({ kind: 'withheld', reason: 'capacity' });
  expect(await empty.files()).toEqual([]);

  fixture.control.verification = {
    kind: 'verified',
    generation,
    cleanupConfirmed: true,
    purgeSessions: [second.sessionId],
  };
  const fourthPath = await published(await fixture.publish(fourth));
  expect(await fixture.files()).toEqual([thirdPath, fourthPath].sort());

  const interrupted = await privateFixture();
  const stagedOnly = { sessionId: 'private-report-old-staging' };
  const preventCommit = vi.fn((_stage: string, _final: string) =>
    Promise.reject(new Error('Synthetic interruption before atomic commit')),
  );
  expect(
    await interrupted.publish(stagedOnly, {
      commitNoReplace: preventCommit,
      remove: blockedRemoval,
    }),
  ).toMatchObject({ kind: 'withheld' });
  const stagingPath = preventCommit.mock.calls[0]?.[0];
  if (!stagingPath) {
    throw new Error('Expected the interruption after private staging');
  }
  expect(await interrupted.files()).toEqual([stagingPath]);
  interrupted.control.verification = {
    kind: 'verified',
    generation,
    cleanupConfirmed: true,
    purgeSessions: [stagedOnly.sessionId],
  };
  const recoveredPath = await published(await interrupted.publish());
  expect(await interrupted.files()).toEqual([recoveredPath]);

  await writeFile(thirdPath, 'Corrupted report inventory specimen');
  const fifth = {
    sessionId: 'private-report-session-five',
    createdAtMs: fixture.control.now,
  };
  expect(await fixture.publish(fifth)).toMatchObject({
    kind: 'withheld',
    reason: 'cleanup',
  });
  expect(await fixture.files()).toEqual([thirdPath, fourthPath].sort());
  expect(await readFile(thirdPath, 'utf8')).toBe(
    'Corrupted report inventory specimen',
  );
});

it('rotates the oldest managed report when local rotation is enabled at maxCount', async () => {
  const fixture = await privateFixture();
  const maxCount = screeningLimits.reportMaxCount;
  const limits = { maxCount, maxBytes: 16_384 };
  const publishedPaths: string[] = [];

  for (let index = 0; index < maxCount; index++) {
    const createdAtMs = epoch + index * 1_000;
    fixture.control.now = createdAtMs;
    const path = await published(
      await fixture.publish({
        sessionId: `private-report-rotation-${String(index)}`,
        createdAtMs,
        limits,
      }),
    );
    publishedPaths.push(path);
  }
  expect(await fixture.files()).toHaveLength(maxCount);

  const nextCreatedAtMs = epoch + maxCount * 1_000;
  fixture.control.now = nextCreatedAtMs;
  const nextSession = {
    sessionId: `private-report-rotation-${String(maxCount)}`,
    createdAtMs: nextCreatedAtMs,
    limits,
  };

  // Default behavior without local rotation remains fail-closed.
  expect(await fixture.publish(nextSession)).toMatchObject({
    kind: 'withheld',
    reason: 'capacity',
  });
  expect(await fixture.files()).toEqual([...publishedPaths].sort());

  const publishWithRotation = (
    faults: Partial<ReportPublicationEffects> = {},
  ) =>
    fixture.publish(Object.assign({}, nextSession, { rotateOldest: true }), {
      ...faults,
    });

  // Unexpected/corrupt inventory file must refuse rotation fail-closed.
  const unexpectedPath = join(fixture.root, 'unexpected-note.txt');
  await writeFile(unexpectedPath, 'unexpected', { mode: 0o600 });
  expect(await publishWithRotation()).toMatchObject({
    kind: 'withheld',
    reason: 'cleanup',
  });
  expect(await fixture.files()).toEqual(
    [...publishedPaths, unexpectedPath].sort(),
  );
  await unlink(unexpectedPath);

  // Failed removal of the oldest report must fail closed without publishing.
  const blockedRemoval = vi.fn(() =>
    Promise.reject(new Error('Synthetic denied rotation removal')),
  );
  expect(await publishWithRotation({ remove: blockedRemoval })).toMatchObject({
    kind: 'withheld',
    reason: 'cleanup',
  });
  expect(await fixture.files()).toEqual([...publishedPaths].sort());

  // With opt-in rotation enabled on a clean inventory, only the oldest report is removed.
  const rotatedPath = await published(await publishWithRotation());
  const remaining = await fixture.files();
  expect(remaining).toHaveLength(maxCount);
  expect(remaining).not.toContain(publishedPaths[0]);
  for (const kept of publishedPaths.slice(1)) {
    expect(remaining).toContain(kept);
  }
  expect(remaining).toContain(rotatedPath);
  const rotatedStat = await lstat(rotatedPath);
  expect(rotatedStat.isFile()).toBe(true);
  if (process.platform !== 'win32') {
    expect(rotatedStat.mode & 0o777).toBe(0o600);
  }
});
