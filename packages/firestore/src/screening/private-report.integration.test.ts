import { expect, it } from 'vitest';
import { ingestionDocuments } from '../ingestion/documents.ts';
import type { PrivateReportSourceView } from './source-ranking.ts';
import { setup } from './test-fixtures/source-ranking/repository.ts';

function completeView(view: PrivateReportSourceView) {
  if (view.kind !== 'complete') {
    throw new Error('Expected the verified complete durable view');
  }
  expect(view.generation).not.toBe('');
  return view;
}

it('verifies complete empty report admission independently of cleanup and bounded reads', async () => {
  const env = await setup();
  const repo = env.source();
  const docs = ingestionDocuments(env.db);
  const input = { ...env.access(), limit: 3 };

  expect(await repo.readPrivateReportView(input)).toMatchObject({
    kind: 'unverified',
  });
  const retained = await env.ingest('81021');
  await repo.recordFixtureAuthority(retained.evidence);
  const admitted = completeView(await repo.readPrivateReportView(input));
  expect(admitted.candidates).toMatchObject([
    {
      vacancy: { identity: retained.record.identity },
      authority: retained.evidence,
    },
  ]);

  // Exercise an actual durable cleanup fence without removing admitted data.
  await docs.control.update({
    cleanup: { kind: 'pending', reason: 'cleanup_pending' },
  });
  expect(await repo.readPrivateReportView(input)).toMatchObject({
    kind: 'unverified',
  });
  expect((await retained.ref.get()).exists).toBe(true);
  await docs.control.update({ cleanup: { kind: 'clear' } });

  const other = await env.ingest('81022');
  await repo.recordFixtureAuthority(other.evidence);
  env.advance(1);
  const withdrawnAt = new Date(
    Date.parse(retained.evidence.receivedAt) + 1,
  ).toISOString();
  await repo.recordFixtureAuthority({
    ...retained.evidence,
    state: 'withdrawn',
    receivedAt: withdrawnAt,
    providerCheckedAt: withdrawnAt,
  });
  const changed = completeView(await repo.readPrivateReportView(input));
  expect(
    changed.candidates.find(
      ({ vacancy }) =>
        vacancy.identity.recordId === retained.record.identity.recordId,
    )?.authority?.state,
  ).toBe('withdrawn');
  expect(changed.generation).not.toBe(admitted.generation);
  expect(
    await repo.readPrivateReportView({ ...input, limit: 1 }),
  ).toMatchObject({ kind: 'incomplete' });
  expect(
    await repo.readPrivateReportView({
      ...input,
      remaining: { reads: 0, writes: 0, deletes: 0 },
    }),
  ).toMatchObject({ kind: 'incomplete' });

  // Set a reconciled zero-row ingestion state in the isolated database.
  const authority = await env.db
    .collection('screeningSourceAuthority')
    .where('evidence.member.identity.recordId', 'in', [
      retained.record.identity.recordId,
      other.record.identity.recordId,
    ])
    .get();
  expect(authority.size).toBe(2);
  const cleanup = env.db.batch();
  for (const doc of authority.docs) {
    cleanup.delete(doc.ref);
  }
  await cleanup
    .delete(retained.ref)
    .delete(other.ref)
    .update(docs.control, { 'retainedCounts.jobicy': 0 })
    .update(docs.source('jobicy'), { retainedCount: 0 })
    .commit();
  const empty = completeView(await repo.readPrivateReportView(input));
  expect(empty.candidates).toEqual([]);
  expect(empty.generation).not.toBe(changed.generation);
  await docs.control.update({
    cleanup: { kind: 'pending', reason: 'cleanup_pending' },
  });
  expect(await repo.readPrivateReportView(input)).toMatchObject({
    kind: 'unverified',
  });
});
