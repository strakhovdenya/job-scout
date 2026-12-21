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

export function verifyWindowsRoot(
  _root: string,
  _staging: string,
  _excludedRoots: readonly string[],
  _inspect: (path: string) => Promise<WindowsPathFacts>,
): Promise<boolean> {
  throw new Error('Issue #52 Windows root scaffold');
}
