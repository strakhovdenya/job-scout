import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { z } from 'zod';
import * as core from '../index.ts';

const storageBudgetSchema = z.object({
  reads: z.int().positive(),
  writes: z.int().positive(),
  deletes: z.int().positive(),
});

const finalStorageReserveSchema = z.object({
  reads: z.int().nonnegative(),
  writes: z.int().nonnegative(),
});

const screeningLimitsSchema = z.object({
  commandMs: z.int().positive(),
  ownershipMs: z.int().positive(),
  finalizationMs: z.int().positive(),
  storageBudget: storageBudgetSchema,
  finalStorageReserve: finalStorageReserveSchema,
  reportMaxCount: z.int().positive(),
  maxRecords: z.int().positive(),
  maxReportBytes: z.int().positive(),
  maxRequests: z.int().positive(),
  maxCommandCount: z.int().positive(),
});

it('exports consistent screening and foreground limit bounds', async () => {
  const exported: unknown = Reflect.get(core, 'screeningLimits');
  const parsed = screeningLimitsSchema.safeParse(exported);
  expect
    .soft(parsed.success, 'Expected @job-scout/core to export screeningLimits')
    .toBe(true);

  if (parsed.success) {
    const limits = parsed.data;
    expect.soft(Object.isFrozen(exported)).toBe(true);
    const rawStorageBudget: unknown =
      typeof exported === 'object' && exported !== null
        ? Reflect.get(exported, 'storageBudget')
        : undefined;
    const rawFinalStorageReserve: unknown =
      typeof exported === 'object' && exported !== null
        ? Reflect.get(exported, 'finalStorageReserve')
        : undefined;
    expect.soft(Object.isFrozen(rawStorageBudget)).toBe(true);
    expect.soft(Object.isFrozen(rawFinalStorageReserve)).toBe(true);
    expect.soft(limits.ownershipMs).toBeGreaterThan(limits.commandMs);
    expect.soft(limits.commandMs).toBeGreaterThan(limits.finalizationMs);
    expect
      .soft(limits.finalStorageReserve.reads)
      .toBeLessThan(limits.storageBudget.reads);
    expect
      .soft(limits.finalStorageReserve.writes)
      .toBeLessThan(limits.storageBudget.writes);
    expect
      .soft(limits.maxCommandCount)
      .toBeGreaterThanOrEqual(limits.maxRequests + 1);
  }

  const sourceRankingPath = new URL(
    '../../../../apps/worker/src/screening/source-ranking.ts',
    import.meta.url,
  );
  const sourceRankingText = await readFile(sourceRankingPath, 'utf8');

  expect
    .soft(
      sourceRankingText,
      'source-ranking.ts must not duplicate Math.min reads clamp',
    )
    .not.toMatch(/Math\.min\(\s*input\.reads\s*,\s*120_000\s*\)/u);
  expect
    .soft(
      sourceRankingText,
      'source-ranking.ts must not duplicate Math.min writes clamp',
    )
    .not.toMatch(/Math\.min\(\s*input\.writes\s*,\s*30_000\s*\)/u);
  expect
    .soft(
      sourceRankingText,
      'source-ranking.ts must not duplicate Math.min deletes clamp',
    )
    .not.toMatch(/Math\.min\(\s*input\.deletes\s*,\s*3_000\s*\)/u);
  expect
    .soft(
      sourceRankingText,
      'source-ranking.ts must not duplicate 2_400_000 commandMs clamp',
    )
    .not.toMatch(/started\s*\+\s*2_400_000/u);
});
