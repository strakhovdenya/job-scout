import { randomUUID } from 'node:crypto';
import { link, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TransactionIo } from '@job-scout/firestore';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { reply } from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from '../screening/test-fixtures/source-ranking/emulator.ts';
import { observation } from '../screening/test-fixtures/source-ranking/records.ts';
import { foregroundFixture, vacancies } from './fixtures.ts';
import { runForeground } from './session.ts';

const dayMs = 86_400_000;
const ownership = z.object({
  generation: z.number(),
  expiresAtMs: z.number(),
  commandDeadlineMs: z.number(),
});

it.each(['stale status', 'incomplete recovery'] as const)(
  'withholds affected rank on %s',
  async (authority) => {
    const fixture = await foregroundFixture();
    const env = await sourceFixture(3, ({ response }) => {
      response.end(reply());
    });
    const effects = {
      ...fixture.effects,
      offlineTransport: env.server.transport,
    };
    await expect(runForeground(fixture.input, effects)).resolves.toMatchObject({
      coverage: { newlyRanked: 1 },
    });
    expect(env.server.requests).toHaveLength(1);

    const health = env.db.doc('ingestionSources/jobicy');
    if (authority === 'incomplete recovery') {
      // A prior interrupted application left an outstanding recovery fence.
      // The otherwise fresh record must not authorize work.
      await health.update({
        statusApplication: { batch: null, recoveryRequired: true },
      });
    } else {
      fixture.advance(dayMs + 1);
    }
    fixture.heldIds.add(100);
    const before = await readdir(fixture.input.privateRoot);
    const missing = await runForeground(
      { ...fixture.input, sessionId: randomUUID() },
      effects,
    );
    expect(missing.coverage).toMatchObject({
      freshAvailable: 0,
      newlyRanked: 0,
      reused: 0,
    });
    expect(env.server.requests).toHaveLength(1);
    const after = await readdir(fixture.input.privateRoot);
    if (authority === 'incomplete recovery') {
      expect(missing.publication).toBe('withheld');
      expect(
        (await health.get()).get('statusApplication.recoveryRequired'),
      ).toBe(true);
      expect(after).toEqual(before);
      return;
    }
    for (const file of after.filter(
      (path) => !before.includes(path) && path.endsWith('.md'),
    )) {
      expect(
        await readFile(join(fixture.input.privateRoot, file), 'utf8'),
      ).not.toContain('Synthetic vacancy 100');
    }
  },
);

it.each(['source revision', 'destination conflict'] as const)(
  'withholds publication when finalization encounters %s',
  async (change) => {
    const fixture = await foregroundFixture();
    const env = await sourceFixture(1, ({ response }) => {
      response.end(reply());
    });
    const conflict = 'Synthetic conflicting snapshot';
    const effects = {
      ...fixture.effects,
      offlineTransport: env.server.transport,
      reportFiles: {
        async writeStage(path: string, bytes: Buffer) {
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
          if (change === 'source revision') {
            await env.ingest([
              observation('100', { title: 'Revised at publication' }),
            ]);
          }
        },
        async commitNoReplace(staged: string, final: string) {
          if (change === 'destination conflict') {
            await writeFile(final, conflict, { flag: 'wx', mode: 0o600 });
          }
          await link(staged, final);
        },
      },
    };
    await expect(runForeground(fixture.input, effects)).resolves.toMatchObject({
      publication: 'withheld',
    });
    expect(env.server.requests).toHaveLength(1);
    expect((await env.attempts()).size).toBe(1);
    const files = await readdir(fixture.input.privateRoot);
    if (change === 'source revision') {
      expect(files).toEqual([]);
      return;
    }
    expect(files).toHaveLength(1);
    for (const file of files) {
      expect(
        await readFile(join(fixture.input.privateRoot, file), 'utf8'),
      ).toBe(conflict);
    }
  },
);

it.each([
  'request cap',
  'rollover',
  'uncertain close',
  'finalization reserve',
] as const)(
  'carries the same session through verified wait and stops on %s',
  async (stop) => {
    const cooldownMs = 425_000;
    const rolloverMs = 500_000;
    const fixture = await foregroundFixture(vacancies(4));
    const owners: z.output<typeof ownership>[] = [];
    const starts: number[] = [];
    const waits: number[] = [];
    const env = await sourceFixture(4, async ({ response }) => {
      const owner = await env.db.collection('screeningOwners').get();
      owners.push(ownership.parse(owner.docs[0]?.get('active')));
      starts.push(fixture.effects.now());
      if (starts.length === 1) {
        response.writeHead(429, { 'retry-after': '425' });
        response.end('{}');
        return;
      }
      if (stop === 'rollover') {
        fixture.advance(rolloverMs - fixture.effects.now());
      }
      response.end(reply());
    });
    if (stop === 'rollover') {
      const allowance = await env.balance();
      const quota = (await env.db.collection('screeningQuota').get()).docs[0];
      if (!quota || !allowance) {
        throw new Error('Expected the verified fixture allowance');
      }
      const boundary = fixture.effects.utcNow() + rolloverMs;
      await quota.ref.update(
        'allowance.meters',
        allowance.meters.map((meter) => {
          if (meter.id === 'requests-day') {
            return { ...meter, endsAtMs: boundary };
          }
          return meter;
        }),
      );
    }
    const wait = async (ms: number) => {
      waits.push(ms);
      if (ms > 5_000) {
        const owner = await env.db.collection('screeningOwners').get();
        expect(owner.size).toBe(1);
        expect(owner.docs[0]?.get('active')).toBeNull();
      }
      await fixture.effects.wait(ms);
    };
    let acknowledgementLost = false;
    const screeningIo: TransactionIo = {
      async runTransaction(maxAttempts, transaction) {
        const result = await env.db.runTransaction(transaction, {
          maxAttempts,
        });
        if (
          stop === 'uncertain close' &&
          starts.length === 1 &&
          result === null
        ) {
          const owner = await env.db.collection('screeningOwners').get();
          if (owner.docs[0]?.get('active') === null) {
            acknowledgementLost = true;
            throw new Error('Synthetic close acknowledgement loss');
          }
        }
        return result;
      },
      readStep(ref) {
        if (acknowledgementLost) {
          return Promise.reject(new Error('Synthetic close readback loss'));
        }
        return ref.get();
      },
    };
    const budget = stop === 'request cap' ? 2 : 4;
    const elapsedMs =
      stop === 'finalization reserve'
        ? 450_000
        : fixture.input.limits.elapsedMs;
    const result = await runForeground(
      {
        ...fixture.input,
        limits: { ...fixture.input.limits, requests: budget, elapsedMs },
      },
      {
        ...fixture.effects,
        wait,
        screeningIo,
        offlineTransport: env.server.transport,
      },
    );
    if (stop === 'uncertain close') {
      expect(acknowledgementLost).toBe(true);
      expect(result.outcome).toBe('close_uncertain');
      expect(starts).toHaveLength(1);
      return;
    }
    if (stop === 'finalization reserve') {
      expect(result.outcome).toBe('deferred');
      expect(starts).toHaveLength(1);
      expect(waits.reduce((total, ms) => total + ms, 0)).toBeLessThan(5_000);
      expect(fixture.effects.now()).toBeLessThan(
        elapsedMs - fixture.input.limits.finalizationMs,
      );
      const owner = await env.db.collection('screeningOwners').get();
      expect(owner.docs[0]?.get('active')).toBeNull();
      return;
    }
    expect(starts).toHaveLength(2);
    const [first, second] = starts;
    expect(first).toBeLessThan(415_000);
    expect(second).toBeGreaterThanOrEqual(cooldownMs);
    expect(second).toBeLessThan(cooldownMs + 415_000);
    for (const owner of owners) {
      expect(owner.expiresAtMs - owner.commandDeadlineMs).toBe(60_000);
    }
    expect(owners[1]?.generation).toBe((owners[0]?.generation ?? 0) + 1);
    for (const [index, owner] of owners.entries()) {
      expect(starts[index]).toBeLessThan(owner.commandDeadlineMs - 5_000);
    }
    expect(result.outcome).toBe('deferred');
    expect(fixture.effects.now()).toBeLessThan(
      fixture.input.limits.elapsedMs - fixture.input.limits.finalizationMs,
    );
    expect((await env.attempts()).size).toBe(2);
  },
);
