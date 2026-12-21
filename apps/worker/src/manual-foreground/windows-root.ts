export interface WindowsPathFacts {
  readonly canonicalPath: string;
  readonly volume: string;
  readonly ownerSid: string;
  readonly access: readonly {
    readonly sid: string;
    readonly inherited: boolean;
    readonly allowed: boolean;
  }[];
  readonly reparsePoint: boolean;
}

function normalizedLocalPath(path: string) {
  if (
    !/^[a-z]:\\/iu.test(path) ||
    win32.normalize(path) !== path ||
    /[:<>"|?*\p{Cc}]/u.test(path.slice(2)) ||
    path.split('\\').some((part) => /[ .]$/u.test(part))
  ) {
    return null;
  }
  return path.toLowerCase();
}

function contains(root: string, path: string) {
  return (
    path === root || path.startsWith(root.endsWith('\\') ? root : root + '\\')
  );
}

function ownerOnly(facts: WindowsPathFacts) {
  return (
    /^S-\d+(?:-\d+)+$/u.test(facts.ownerSid) &&
    facts.access.some(
      ({ sid, allowed }) => sid === facts.ownerSid && allowed,
    ) &&
    facts.access.every(({ sid, allowed }) => sid === facts.ownerSid && allowed)
  );
}

export async function verifyWindowsRoot(
  root: string,
  staging: string,
  excludedRoots: readonly string[],
  inspect: (path: string) => Promise<WindowsPathFacts>,
): Promise<boolean> {
  const rootPath = normalizedLocalPath(root);
  const stagingPath = normalizedLocalPath(staging);
  if (
    rootPath === null ||
    stagingPath === null ||
    win32.dirname(rootPath) === rootPath ||
    !contains(rootPath, stagingPath)
  ) {
    return false;
  }
  for (const excluded of excludedRoots) {
    const path = normalizedLocalPath(excluded);
    if (path === null || contains(path, rootPath) || contains(rootPath, path)) {
      return false;
    }
  }

  try {
    let stagingVolume: string | undefined;
    let owner: string | undefined;
    for (let path = staging; ; path = win32.dirname(path)) {
      const facts = await inspect(path);
      const canonical = normalizedLocalPath(facts.canonicalPath);
      if (
        canonical === null ||
        canonical !== normalizedLocalPath(path) ||
        facts.reparsePoint ||
        !facts.volume
      ) {
        return false;
      }
      if (contains(rootPath, canonical)) {
        stagingVolume ??= facts.volume.toLowerCase();
        owner ??= facts.ownerSid;
        if (
          !ownerOnly(facts) ||
          facts.ownerSid !== owner ||
          facts.volume.toLowerCase() !== stagingVolume
        ) {
          return false;
        }
      }
      if (path === win32.dirname(path)) {
        return true;
      }
    }
  } catch {
    return false;
  }
}
import { win32 } from 'node:path';
