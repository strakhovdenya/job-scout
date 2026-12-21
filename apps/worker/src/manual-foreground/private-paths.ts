import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { candidateProfileSchema } from '@job-scout/core';
import { z } from 'zod';
import { verifyWindowsRoot } from './windows-root.ts';

const execute = promisify(execFile);
const profileByteLimit = 1024 * 1024;
const repositoryRoot = resolve(
  fileURLToPath(new URL('../../../../', import.meta.url)),
);
const pathFacts = z.strictObject({
  canonicalPath: z.string(),
  volume: z.string(),
  ownerSid: z.string(),
  access: z.array(
    z.strictObject({
      sid: z.string(),
      inherited: z.boolean(),
      allowed: z.boolean(),
    }),
  ),
  reparsePoint: z.boolean(),
  currentSid: z.string(),
});

const inspectPath = `
$ErrorActionPreference = 'Stop'
$sidType = [Security.Principal.SecurityIdentifier]
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$result = @(foreach ($path in (ConvertFrom-Json $env:JOBSCOUT_INSPECT_PRIVATE_PATH)) {
  $item = Get-Item -LiteralPath $path -Force
  $acl = Get-Acl -LiteralPath $path
  $rules = @($acl.GetAccessRules($true, $true, $sidType) | ForEach-Object {
    @{ sid = $_.IdentityReference.Value; inherited = $_.IsInherited; allowed = $_.AccessControlType -eq 'Allow' }
  })
  @{
    canonicalPath = $item.FullName
    volume = [IO.Path]::GetPathRoot($item.FullName)
    ownerSid = $acl.GetOwner($sidType).Value
    access = $rules
    reparsePoint = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
    currentSid = $owner
  }
})
ConvertTo-Json -InputObject $result -Compress -Depth 4
`;

async function verifyWindowsPaths(
  root: string,
  staging: string,
  excluded: readonly string[],
) {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) {
    return false;
  }
  const powershell = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const paths: string[] = [];
  for (let path = staging; ; path = dirname(path)) {
    paths.push(path);
    if (paths.length > 32) {
      return false;
    }
    if (dirname(path) === path) {
      break;
    }
  }
  const { stdout } = await execute(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', inspectPath],
    {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        JOBSCOUT_INSPECT_PRIVATE_PATH: JSON.stringify(paths),
      },
    },
  );
  const entries = z
    .array(pathFacts)
    .length(paths.length)
    .parse(JSON.parse(stdout));
  const factsByPath = new Map(
    paths.map((path, index) => [path, entries[index]]),
  );
  return verifyWindowsRoot(root, staging, excluded, async (path) => {
    const entry = factsByPath.get(path);
    if (entry?.canonicalPath.toLowerCase() !== path.toLowerCase()) {
      throw new Error('Unverified Windows path');
    }
    const { currentSid, ...facts } = entry;
    return {
      ...facts,
      ownerSid: facts.ownerSid === currentSid ? facts.ownerSid : '',
      canonicalPath: await realpath(path),
    };
  });
}

function within(root: string, path: string) {
  const suffix = relative(root, path);
  return (
    suffix === '' ||
    (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep))
  );
}

export async function verifyPrivateDirectory(root: string) {
  const excluded = [repositoryRoot];
  for (const name of [
    'OneDrive',
    'OneDriveCommercial',
    'OneDriveConsumer',
    'RUNNER_WORKSPACE',
  ]) {
    const path = process.env[name];
    if (path && isAbsolute(path)) {
      excluded.push(resolve(path));
    }
  }
  try {
    if (!isAbsolute(root) || resolve(root) !== root || root === dirname(root)) {
      return false;
    }
    if (excluded.some((path) => within(path, root) || within(root, path))) {
      return false;
    }
    if (!(await lstat(root)).isDirectory()) {
      return false;
    }
    if (process.platform === 'win32') {
      return await verifyWindowsPaths(root, root, excluded);
    }
    const stat = await lstat(root);
    return (
      (await realpath(root)) === root &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o777) === 0o700
    );
  } catch {
    return false;
  }
}

export async function verifyPrivateReportFile(root: string, file: string) {
  if (dirname(file) !== root) {
    return false;
  }
  if (process.platform !== 'win32') {
    return true;
  }
  try {
    return await verifyWindowsPaths(root, file, [repositoryRoot]);
  } catch {
    return false;
  }
}

export async function readPrivateJson(path: string): Promise<unknown> {
  const parent = dirname(path);
  if (resolve(path) !== path || !(await verifyPrivateDirectory(parent))) {
    throw new Error('Unverified profile directory');
  }
  const before = await lstat(path, { bigint: true });
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > BigInt(profileByteLimit)
  ) {
    throw new Error('Unverified profile file');
  }
  if (process.platform === 'win32') {
    if (!(await verifyWindowsPaths(parent, path, [repositoryRoot]))) {
      throw new Error('Unverified profile access');
    }
  } else if (
    before.uid !== BigInt(process.getuid?.() ?? -1) ||
    (before.mode & 0o777n) !== 0o600n
  ) {
    throw new Error('Unverified profile access');
  }
  const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
  const file = await open(path, constants.O_RDONLY | noFollow);
  try {
    const current = await file.stat({ bigint: true });
    if (
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.nlink !== 1n
    ) {
      throw new Error('Profile changed during admission');
    }
    const buffer = Buffer.alloc(profileByteLimit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) {
        return JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            buffer.subarray(0, length),
          ),
        );
      }
      length += bytesRead;
    }
    throw new Error('Profile exceeds the private size limit');
  } finally {
    await file.close();
  }
}

export async function readPrivateProfile(path: string) {
  return candidateProfileSchema.parse(await readPrivateJson(path));
}
