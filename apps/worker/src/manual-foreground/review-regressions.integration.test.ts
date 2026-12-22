import { readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { reply } from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import { sourceFixture } from '../screening/test-fixtures/source-ranking/emulator.ts';
import { observation } from '../screening/test-fixtures/source-ranking/records.ts';
import { foregroundFixture, vacancies } from './fixtures.ts';
import { runForeground } from './session.ts';

it('withholds an exact historical report while required cleanup is pending', async () => {
  const fixture = await foregroundFixture();
  const env = await sourceFixture(1, ({ response }) => {
    response.end(reply());
  });
  const { input } = fixture;
  const effects = {
    ...fixture.effects,
    offlineTransport: env.server.transport,
  };
  await expect(runForeground(input, effects)).resolves.toMatchObject({
    publication: 'published',
    coverage: { newlyRanked: 1 },
  });
  const reports = await readdir(input.privateRoot);
  const sourceRequests = fixture.effects.dispatchSource.mock.calls.length;
  const control = env.db.doc('ingestionControl/worker');
  await control.update({
    cleanup: { kind: 'pending', reason: 'cleanup_pending' },
  });
  await expect(runForeground(input, effects)).resolves.toMatchObject({
    publication: 'withheld',
  });

  await control.update({ cleanup: { kind: 'clear' } });
  const inventory = await env.db.collection('screeningSourceInventory').get();
  expect(inventory.size).toBe(1);
  for (const row of inventory.docs) {
    const saved = row.data();
    await row.ref.update({ erasing: { due: true, paths: [] } });
    await expect(runForeground(input, effects)).resolves.toMatchObject({
      publication: 'withheld',
    });
    await row.ref.set(saved);
  }
  fixture.advance(86_400_001);
  const records = await env.db.collection('ingestionVacancies').get();
  const checkedAt = new Date(fixture.effects.utcNow()).toISOString();
  for (const record of records.docs) {
    await record.ref.update({
      availability: {
        state: 'closed',
        reason: 'jobicy_closed',
        checkedAt,
        providerCheckedAt: checkedAt,
      },
    });
  }
  await expect(runForeground(input, effects)).resolves.toMatchObject({
    outcome: 'complete',
    publication: 'reconciled',
  });
  expect(await readdir(input.privateRoot)).toEqual(reports);
  expect(fixture.effects.dispatchSource).toHaveBeenCalledTimes(sourceRequests);
  expect(env.server.requests).toHaveLength(1);
});

it('refuses an oversized retained view before any source or AI request', async () => {
  const fixture = await foregroundFixture([]);
  const env = await sourceFixture(1, ({ response }) => {
    response.end(reply());
  });
  await env.ingest(
    vacancies(4).map(({ id, jobTitle }) =>
      observation(String(id), { title: jobTitle }),
    ),
  );
  const input = {
    ...fixture.input,
    limits: { ...fixture.input.limits, reportBytes: 4096 },
  };
  await expect(
    runForeground(input, {
      ...fixture.effects,
      offlineTransport: env.server.transport,
    }),
  ).resolves.toMatchObject({
    outcome: 'refused',
  });
  expect(fixture.effects.dispatchSource).not.toHaveBeenCalled();
  expect(fixture.effects.loadCredential).not.toHaveBeenCalled();
  expect(env.server.requests).toHaveLength(0);
});
