import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { foregroundFixture } from './fixtures.ts';
import { runForeground, type ForegroundInput } from './session.ts';

it('refuses unsafe admission and runs collection-only without AI', async () => {
  const { input, effects } = await foregroundFixture();
  const badProfile = join(dirname(input.profilePath), 'invalid.json');
  const oversizedProfile = join(dirname(input.profilePath), 'oversized.json');
  const profileDirectory = join(dirname(input.profilePath), 'directory');
  await writeFile(badProfile, '{}');
  await writeFile(
    oversizedProfile,
    Buffer.concat([
      await readFile(input.profilePath),
      Buffer.alloc(1024 * 1024, 0x20),
    ]),
  );
  await mkdir(profileDirectory);
  const unsafe: ForegroundInput[] = [
    { ...input, mode: 'production' },
    { ...input, target: { ...input.target, firestore: { mode: 'cloud' } } },
    { ...input, profilePath: badProfile },
    { ...input, profilePath: oversizedProfile },
    { ...input, profilePath: profileDirectory },
    { ...input, privateRoot: process.cwd() },
    { ...input, limits: { ...input.limits, reportBytes: 1 } },
    { ...input, limits: { ...input.limits, finalizationMs: 0 } },
  ];
  for (const candidate of unsafe) {
    await expect(runForeground(candidate, effects)).resolves.toMatchObject({
      outcome: 'refused',
    });
  }
  expect(effects.lookupSource).not.toHaveBeenCalled();
  expect(effects.dispatchSource).not.toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
});

it('continues within cumulative budgets and protects close and finalization', async () => {
  const { input, effects } = await foregroundFixture();
  const noWorkWindow = {
    ...input,
    limits: { ...input.limits, elapsedMs: 35_000, finalizationMs: 35_000 },
  };
  await expect(runForeground(noWorkWindow, effects)).resolves.toMatchObject({
    outcome: 'refused',
  });
  expect(effects.wait).not.toHaveBeenCalled();
  expect(effects.dispatchSource).not.toHaveBeenCalled();
  expect(effects.loadCredential).not.toHaveBeenCalled();
});
