import { expect, it } from 'vitest';
import { verifyWindowsRoot, type WindowsPathFacts } from './windows-root.ts';

it('admits a verified private Windows root and refuses unsafe ACLs and paths', async () => {
  const root = String.raw`D:\private\reports`;
  const staging = root + String.raw`\.staging`;
  const repo = String.raw`D:\workspace`;
  const sid = 'S-1-5-21-100-100-100-1000';
  const inspect = (path: string): Promise<WindowsPathFacts> =>
    Promise.resolve({
      canonicalPath: path,
      volume: 'D:',
      ownerSid: sid,
      access: [{ sid, inherited: false, allowed: true }],
      reparsePoint: false,
    });
  await expect(verifyWindowsRoot(root, staging, [repo], inspect)).resolves.toBe(
    true,
  );
  await expect(
    verifyWindowsRoot(root, staging, [repo], async (path) => ({
      ...(await inspect(path)),
      access: [{ sid: 'S-1-1-0', inherited: true, allowed: true }],
    })),
  ).resolves.toBe(false);
  await expect(
    verifyWindowsRoot(root, staging, [repo], async (path) => ({
      ...(await inspect(path)),
      reparsePoint: path === String.raw`D:\private`,
    })),
  ).resolves.toBe(false);
  await expect(
    verifyWindowsRoot(root, staging, [repo], async (path) => ({
      ...(await inspect(path)),
      canonicalPath: path === root ? repo + String.raw`\redirected` : path,
    })),
  ).resolves.toBe(false);
  await expect(
    verifyWindowsRoot(root, staging, [repo], async (path) => ({
      ...(await inspect(path)),
      volume: path === staging ? 'E:' : 'D:',
    })),
  ).resolves.toBe(false);
  await expect(
    verifyWindowsRoot(root, staging, [repo], () =>
      Promise.reject(new Error('ACL unavailable')),
    ),
  ).resolves.toBe(false);
});
