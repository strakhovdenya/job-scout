import { createHash } from 'node:crypto';
import type { BigIntStats, Stats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ReportProjection } from './private-report.ts';

export type ReportPublication =
  | {
      readonly kind: 'published';
      readonly path: string;
      readonly byteLength: number;
    }
  | {
      readonly kind: 'withheld';
      readonly reason:
        | 'authority'
        | 'incomplete'
        | 'privacy'
        | 'conflict'
        | 'readback'
        | 'cleanup'
        | 'capacity';
    };

export interface ReportPublicationEffects {
  readonly now: () => number;
  readonly verifyRoot: (root: string) => Promise<boolean>;
  readonly verifyFile?: (root: string, path: string) => Promise<boolean>;
  readonly verifyCurrent: () => Promise<
    | {
        readonly kind: 'verified';
        readonly generation: string;
        readonly cleanupConfirmed: boolean;
        readonly purgeSessions: readonly string[];
      }
    | { readonly kind: 'unverified' }
  >;
  readonly writeStage: (path: string, bytes: Buffer) => Promise<void>;
  readonly commitNoReplace: (
    stagedPath: string,
    finalPath: string,
  ) => Promise<void>;
  readonly readPublished: (path: string) => Promise<Buffer>;
  readonly remove: (path: string) => Promise<void>;
}

interface PublicationInput {
  readonly root: string;
  readonly sessionId: string;
  readonly createdAtMs: number;
  readonly projection: ReportProjection;
  readonly rotateOldest?: boolean;
  readonly limits: {
    readonly maxCount: number;
    readonly maxBytes: number;
    readonly maxAgeMs?: number;
  };
}
type WithheldReason = Extract<
  ReportPublication,
  { kind: 'withheld' }
>['reason'];
type Verification = Awaited<
  ReturnType<ReportPublicationEffects['verifyCurrent']>
>;
const defaultAgeMs = 72 * 60 * 60 * 1_000;
const lockName = '.report-publication';
const managedName = /^report-([0-9]{1,15})-([a-f0-9]{64})\.(md|stage)$/u;

function withheld(reason: WithheldReason): ReportPublication {
  return { kind: 'withheld', reason };
}

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) {
      return null;
    }
    throw error;
  }
}

function ownerOnly(stat: Stats | BigIntStats, mode: number) {
  return (
    process.platform === 'win32' ||
    (Number(stat.uid) === process.getuid?.() &&
      (Number(stat.mode) & 0o777) === mode)
  );
}

async function interruptedLink(stagedPath: string, finalPath: string) {
  const stage = await lstat(stagedPath, { bigint: true });
  const final = await lstat(finalPath, { bigint: true });
  if (
    stage.isFile() &&
    final.isFile() &&
    ownerOnly(stage, 0o600) &&
    ownerOnly(final, 0o600) &&
    stage.nlink === 2n &&
    final.nlink === 2n &&
    stage.dev === final.dev &&
    stage.ino === final.ino
  ) {
    return final;
  }
  return null;
}

async function writePrivateStage(path: string, bytes: Buffer) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function checkedRoot(root: string) {
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    (await realpath(root)) !== root
  ) {
    return null;
  }
  for (let path = root; ; path = dirname(path)) {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return null;
    }
    if (path === dirname(path)) {
      break;
    }
  }
  const stat = await lstat(root);
  return ownerOnly(stat, 0o700) ? stat : null;
}

async function hasMarkdownHeader(path: string) {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer.toString('utf8') === '# ';
  } finally {
    await file.close();
  }
}

async function removeVerified(
  path: string,
  remove: ReportPublicationEffects['remove'],
) {
  try {
    await remove(path);
    return (await statIfPresent(path)) === null;
  } catch {
    return false;
  }
}

function currentFailure(verification: Verification, generation: string) {
  if (
    verification.kind !== 'verified' ||
    verification.generation !== generation
  ) {
    return 'authority';
  }
  if (!verification.cleanupConfirmed) {
    return 'cleanup';
  }
  return null;
}

async function inspectInventory(
  input: PublicationInput,
  effects: ReportPublicationEffects,
  purge: ReadonlySet<string>,
  now: number,
  age: number,
  session: string,
  finalPath: string,
  stagedPath: string,
  expectedBytes: number,
): Promise<
  | { reason: WithheldReason }
  | { found: boolean; linkedStage: BigIntStats | null }
> {
  let count = 0;
  let bytes = 0;
  let found = false;
  let linkedStage: BigIntStats | null = null;
  const managedReports: { path: string; created: number; size: number }[] = [];
  const directory = await opendir(input.root);
  // An extra file can be a stage left by an interrupted invocation.
  let scanned = 0;
  for await (const entry of directory) {
    if (++scanned > input.limits.maxCount + 2) {
      return { reason: 'cleanup' } as const;
    }
    if (entry.name === lockName && entry.isDirectory()) {
      continue;
    }
    const match = managedName.exec(entry.name);
    if (!match) {
      return { reason: 'cleanup' } as const;
    }
    const [, time, id, type] = match;
    const created = Number(time);
    const path = join(input.root, entry.name);
    const stat = await lstat(path);
    if (
      !id ||
      String(created) !== time ||
      created > now ||
      !stat.isFile() ||
      !ownerOnly(stat, 0o600)
    ) {
      return { reason: 'cleanup' } as const;
    }
    if (stat.nlink !== 1) {
      if (stat.nlink !== 2 || (path !== stagedPath && path !== finalPath)) {
        return { reason: 'cleanup' } as const;
      }
      linkedStage ??= await interruptedLink(stagedPath, finalPath);
      if (!linkedStage) {
        return { reason: 'cleanup' } as const;
      }
      // The stage and report occupy one inode and one report slot.
      if (path === stagedPath || purge.has(session)) {
        continue;
      }
    }
    if (
      purge.has(id) ||
      now - created >= age ||
      (type === 'stage' && path === stagedPath)
    ) {
      if (!(await removeVerified(path, effects.remove))) {
        return { reason: 'cleanup' } as const;
      }
      continue;
    }
    if (id === session && path !== finalPath) {
      return { reason: 'conflict' } as const;
    }
    if (path === finalPath) {
      found = true;
    } else if (!(await hasMarkdownHeader(path))) {
      return { reason: 'cleanup' } as const;
    } else {
      managedReports.push({ path, created, size: stat.size });
    }
    count++;
    if (stat.size > input.limits.maxBytes - bytes) {
      return { reason: 'capacity' } as const;
    }
    bytes += stat.size;
  }
  if (linkedStage && purge.has(session)) {
    if (
      !(await removeVerified(stagedPath, effects.remove)) ||
      !(await removeVerified(finalPath, effects.remove))
    ) {
      return { reason: 'cleanup' } as const;
    }
    return { reason: 'authority' } as const;
  }
  if (linkedStage && !found) {
    return { reason: 'cleanup' } as const;
  }
  if (
    count + Number(!found) > input.limits.maxCount &&
    input.rotateOldest === true &&
    !found
  ) {
    managedReports.sort(
      (left, right) =>
        left.created - right.created ||
        (left.path < right.path ? -1 : Number(left.path > right.path)),
    );
    while (count + 1 > input.limits.maxCount && managedReports.length > 0) {
      const oldest = managedReports.shift();
      if (!oldest || !(await removeVerified(oldest.path, effects.remove))) {
        return { reason: 'cleanup' } as const;
      }
      count--;
      bytes -= oldest.size;
    }
  }
  if (
    count + Number(!found) > input.limits.maxCount ||
    (!found && expectedBytes > input.limits.maxBytes - bytes)
  ) {
    return { reason: 'capacity' } as const;
  }
  return { found, linkedStage };
}

async function acknowledge(
  finalPath: string,
  expected: Buffer,
  read: ReportPublicationEffects['readPublished'],
): Promise<ReportPublication> {
  try {
    const stat = await lstat(finalPath);
    if (!stat.isFile() || !ownerOnly(stat, 0o600) || stat.nlink > 2) {
      return withheld('privacy');
    }
    if (
      stat.size !== expected.byteLength ||
      digest(await read(finalPath)) !== digest(expected)
    ) {
      return withheld('conflict');
    }
    return {
      kind: 'published',
      path: finalPath,
      byteLength: expected.byteLength,
    };
  } catch {
    return withheld('readback');
  }
}

function validSession(session: string) {
  return /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(session);
}

export async function cleanExpiredPrivateReports(
  input: {
    readonly root: string;
    readonly now: () => number;
    readonly maxCount: number;
    readonly open: () => boolean;
  },
  effects: Pick<ReportPublicationEffects, 'verifyRoot'> &
    Partial<Pick<ReportPublicationEffects, 'remove' | 'verifyFile'>>,
) {
  const { root, now, maxCount, open } = input;
  const lock = join(root, lockName);
  const remove = effects.remove ?? unlink;
  let locked = false;
  try {
    if (
      !open() ||
      !(await checkedRoot(root)) ||
      !(await effects.verifyRoot(root))
    ) {
      return false;
    }
    await mkdir(lock, { mode: 0o700 });
    locked = true;
    let count = 0;
    const directory = await opendir(root);
    for await (const entry of directory) {
      if (!open() || ++count > maxCount + 2) {
        return false;
      }
      if (entry.name === lockName) {
        continue;
      }
      const match = managedName.exec(entry.name);
      if (!match || Number(match[1]) > now()) {
        return false;
      }
      if (now() - Number(match[1]) < defaultAgeMs) {
        continue;
      }
      const path = join(root, entry.name);
      const info = await lstat(path);
      if (
        !info.isFile() ||
        !ownerOnly(info, 0o600) ||
        info.nlink !== 1 ||
        (effects.verifyFile && !(await effects.verifyFile(root, path))) ||
        !(await removeVerified(path, remove))
      ) {
        return false;
      }
    }
    await rmdir(lock);
    locked = false;
    return true;
  } catch {
    return false;
  } finally {
    if (locked) {
      await rmdir(lock).catch(() => undefined);
    }
  }
}

export async function reconcilePrivateReport(
  input: {
    root: string;
    createdAtMs: number;
    sessionId: string;
    expected: { digest: string; bytes: number };
    now: number;
  },
  effects: Pick<ReportPublicationEffects, 'verifyRoot'> &
    Partial<Pick<ReportPublicationEffects, 'readPublished' | 'verifyFile'>>,
) {
  if (
    !validSession(input.sessionId) ||
    input.createdAtMs > input.now ||
    input.now - input.createdAtMs >= defaultAgeMs ||
    !(await checkedRoot(input.root)) ||
    !(await effects.verifyRoot(input.root))
  ) {
    return 'withheld';
  }
  const destination = join(
    input.root,
    `report-${input.createdAtMs}-${digest(input.sessionId)}.md`,
  );
  try {
    const stat = await statIfPresent(destination);
    if (stat === null) {
      return 'missing';
    }
    if (stat.isFile() && stat.nlink === 2) {
      return 'missing';
    }
    if (
      !stat.isFile() ||
      !ownerOnly(stat, 0o600) ||
      stat.nlink !== 1 ||
      stat.size !== input.expected.bytes ||
      (effects.verifyFile &&
        !(await effects.verifyFile(input.root, destination)))
    ) {
      return 'withheld';
    }
    const bytes = await (effects.readPublished ?? readFile)(destination);
    return digest(bytes) === input.expected.digest ? 'reconciled' : 'withheld';
  } catch {
    return 'withheld';
  }
}

export async function publishPrivateReport(
  input: PublicationInput,
  effects: Pick<
    ReportPublicationEffects,
    'now' | 'verifyRoot' | 'verifyCurrent'
  > &
    Partial<ReportPublicationEffects>,
): Promise<ReportPublication> {
  const files: ReportPublicationEffects = {
    writeStage: writePrivateStage,
    commitNoReplace: link,
    readPublished: readFile,
    remove: unlink,
    ...effects,
  };
  const { root, projection, createdAtMs, sessionId, limits } = input;
  if (projection.kind !== 'complete') {
    return withheld('incomplete');
  }
  const age = limits.maxAgeMs ?? defaultAgeMs;
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
  const now = effects.now();
  if (
    !positive(age) ||
    !positive(limits.maxCount) ||
    !positive(limits.maxBytes) ||
    !positive(createdAtMs) ||
    createdAtMs >= 10 ** 15 ||
    !positive(now) ||
    now < createdAtMs ||
    now - createdAtMs >= age ||
    !validSession(sessionId) ||
    projection.byteLength !== Buffer.byteLength(projection.markdown) ||
    projection.byteLength > limits.maxBytes ||
    !projection.markdown.startsWith('# ')
  ) {
    return withheld('capacity');
  }
  const session = digest(sessionId);
  const finalPath = join(root, `report-${createdAtMs}-${session}.md`);
  const stagedPath = join(root, `report-${createdAtMs}-${session}.stage`);
  const lock = join(root, lockName);
  let directory: Stats | null;
  try {
    directory = await checkedRoot(root);
    if (!directory || !(await effects.verifyRoot(root))) {
      return withheld('privacy');
    }
  } catch {
    return withheld('privacy');
  }
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch {
    return withheld('cleanup');
  }
  let result: ReportPublication = withheld('cleanup');
  try {
    result = await publishLocked();
  } catch {
    result = withheld('cleanup');
  }
  try {
    await rmdir(lock);
  } catch {
    return withheld('cleanup');
  }
  return result;

  async function publishLocked(): Promise<ReportPublication> {
    if (projection.kind !== 'complete') {
      return withheld('incomplete');
    }
    const verify = async () => {
      try {
        return await effects.verifyCurrent();
      } catch {
        return { kind: 'unverified' } as const;
      }
    };
    const initial = await verify();
    const failure = currentFailure(initial, projection.generation);
    if (failure || initial.kind !== 'verified') {
      return withheld(failure ?? 'authority');
    }
    if (
      initial.purgeSessions.length > limits.maxCount + 1 ||
      !initial.purgeSessions.every(validSession)
    ) {
      return withheld('cleanup');
    }
    const purge = new Set(initial.purgeSessions.map(digest));
    const inventory = await inspectInventory(
      input,
      files,
      purge,
      now,
      age,
      session,
      finalPath,
      stagedPath,
      projection.byteLength,
    );
    if ('reason' in inventory) {
      return withheld(inventory.reason);
    }
    const { found, linkedStage } = inventory;
    if (purge.has(session)) {
      return withheld('authority');
    }
    const bytes = Buffer.from(projection.markdown, 'utf8');
    const generation = projection.generation;
    if (!found) {
      try {
        await files.writeStage(stagedPath, bytes);
      } catch {
        // An unsuccessful write may have created a partial stage. It stays
        // private and is subject to the same verified cleanup on retry.
        return withheld('cleanup');
      }
    }
    let publication: ReportPublication;
    try {
      publication = await finish();
    } catch {
      publication = withheld('privacy');
    }
    if (!found && !(await removeVerified(stagedPath, files.remove))) {
      return withheld('cleanup');
    }
    return publication;

    async function finish(): Promise<ReportPublication> {
      const currentRoot = await checkedRoot(root);
      if (
        !currentRoot ||
        currentRoot.dev !== directory?.dev ||
        currentRoot.ino !== directory.ino ||
        !(await effects.verifyRoot(root))
      ) {
        return withheld('privacy');
      }
      if (!found) {
        const stage = await lstat(stagedPath);
        if (
          !stage.isFile() ||
          !ownerOnly(stage, 0o600) ||
          stage.dev !== currentRoot.dev ||
          stage.nlink !== 1 ||
          stage.size !== bytes.byteLength ||
          (files.verifyFile && !(await files.verifyFile(root, stagedPath))) ||
          !bytes.equals(await readFile(stagedPath))
        ) {
          return withheld('privacy');
        }
      }
      const current = await verify();
      const failure = currentFailure(current, generation);
      if (failure || current.kind !== 'verified') {
        return withheld(failure ?? 'authority');
      }
      if (
        current.purgeSessions.length > limits.maxCount + 1 ||
        !current.purgeSessions.every(
          (id) => validSession(id) && purge.has(digest(id)),
        )
      ) {
        return withheld('cleanup');
      }
      const commitTime = effects.now();
      if (
        !positive(commitTime) ||
        commitTime < now ||
        commitTime - createdAtMs >= age
      ) {
        return withheld('authority');
      }
      if (!found) {
        try {
          await files.commitNoReplace(stagedPath, finalPath);
        } catch {
          // A lost acknowledgement and a competing file both require readback.
        }
      }
      if (files.verifyFile && !(await files.verifyFile(root, finalPath))) {
        return withheld('privacy');
      }
      const readback = await acknowledge(finalPath, bytes, files.readPublished);
      if (readback.kind !== 'published' || !linkedStage) {
        return readback;
      }
      const pair = await interruptedLink(stagedPath, finalPath);
      if (pair?.dev !== linkedStage.dev || pair.ino !== linkedStage.ino) {
        return withheld('privacy');
      }
      if (!(await removeVerified(stagedPath, files.remove))) {
        return withheld('cleanup');
      }
      const final = await lstat(finalPath, { bigint: true });
      if (
        final.dev !== pair.dev ||
        final.ino !== pair.ino ||
        final.nlink !== 1n
      ) {
        return withheld('cleanup');
      }
      return readback;
    }
  }
}
