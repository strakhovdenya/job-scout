import { expect, it } from 'vitest';
import type { TransactionIo } from '../index.ts';
import {
  confirmed,
  registration,
  setup,
  work,
} from './test-fixtures/source-ranking/repository.ts';

it('keeps cleanup discovery after the erasure transaction loses its acknowledgement', async () => {
  const env = await setup();
  const vacancy = await env.ingest('91');
  await env.source().recordFixtureAuthority(vacancy.evidence);
  const repo = env.screening();
  const lease = await env.acquire(
    repo,
    'cleanup-ack-' + vacancy.record.identity.recordId,
  );
  const registered = confirmed(
    await repo.registerWork(
      registration(
        work(vacancy.record, vacancy.evidence),
        lease,
        'cleanup-ack-register',
      ),
    ),
  );
  await vacancy.ref.delete();
  const input = {
    ...env.access(),
    limit: 1,
    continuation: null,
  };
  expect((await env.source().cleanDerivatives(input)).kind).toBe('incomplete');
  expect((await env.db.collection('screeningWork').get()).size).toBe(1);
  confirmed(await repo.close({ lease, operationId: 'cleanup-ack-close' }));

  const measured = { reads: 0, writes: 0, deletes: 0 };
  const io: TransactionIo = {
    runTransaction(maxAttempts, action) {
      return env.faults.seam.runTransaction(maxAttempts, (tx) =>
        action(
          new Proxy(tx, {
            get(target, key): unknown {
              const method: unknown = Reflect.get(target, key);
              if (typeof method !== 'function') {
                return method;
              }
              return (...args: unknown[]): unknown => {
                if (key === 'get') {
                  measured.reads++;
                } else if (key === 'set') {
                  measured.writes++;
                } else if (key === 'delete') {
                  measured.deletes++;
                }
                return Reflect.apply(method, target, args);
              };
            },
          }),
        ),
      );
    },
    readStep(ref) {
      measured.reads++;
      return env.faults.seam.readStep(ref);
    },
  };
  env.faults.enable('lose_ack');
  const interrupted = await env.source(io).cleanDerivatives(input);
  expect(interrupted.kind).toBe('incomplete');
  const inventory = env.db.collection('screeningSourceInventory');
  const staged = await inventory.get();
  expect(staged.size).toBe(1);
  expect(staged.docs[0]?.data()).toMatchObject({ erasing: { due: true } });
  expect((await env.db.collection('screeningWork').get()).size).toBe(0);
  expect(registered.workKey).toEqual(expect.any(String));

  const resumed = await env.source(io).cleanDerivatives({
    ...input,
    continuation: interrupted.continuation,
  });
  expect(resumed.kind).toBe('verified');
  expect((await inventory.get()).empty).toBe(true);
  expect(measured).toEqual({ reads: 13, writes: 1, deletes: 5 });
}, 60_000);
