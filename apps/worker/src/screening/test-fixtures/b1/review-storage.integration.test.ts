import {
  createScreeningRepository,
  type ScreeningMutation,
  type TransactionIo,
} from '@job-scout/firestore';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { evaluationEmulator } from './evaluation-emulator.ts';

const commandLimit = {
  requests: 1,
  inputTokens: 100,
  completionTokens: 100,
  combinedTokens: 200,
};

function confirmed<T>(result: ScreeningMutation<T>): T {
  if (result.kind !== 'confirmed') {
    throw new Error('Expected a confirmed repository operation');
  }
  return result.value;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it('holds storage across an ordinary restart and rejects a depleted command', async () => {
  const { db, target } = await evaluationEmulator();
  const utc = Date.now();
  const controls = {
    now: () => 0,
    utcNow: () => utc,
    signal: new AbortController().signal,
  };
  const first = createScreeningRepository(target, controls);
  onTestFinished(() => first.dispose());
  const logicalCommandId = 'same-command';
  const acquisition = {
    operationId: 'first-acquire',
    ownerToken: 'first-owner',
    logicalCommandId,
    commandLimit,
  };
  const lease = confirmed(await first.acquire(acquisition));
  const [document] = (await db.collection('screeningCommands').get()).docs;
  if (!document) {
    throw new Error('Expected the persisted command');
  }
  expect((await document.ref.get()).get('storage')).toBeNull();
  confirmed(await first.close({ operationId: 'first-close', lease }));
  expect((await document.ref.get()).get('storage.reads')).toBe(
    120_000 - 128 - 20 - 16,
  );
  // Place the intact command close to exhaustion without making thousands of RPCs.
  await document.ref.update({ 'storage.reads': 19 });
  const next = createScreeningRepository(target, controls);
  onTestFinished(() => next.dispose());
  const reopened = {
    ...acquisition,
    operationId: 'second-acquire',
    ownerToken: 'second-owner',
  };
  expect(await next.acquire(reopened)).toEqual({
    kind: 'refused',
    reason: 'storage_limit',
  });
  const newLease = confirmed(
    await next.acquire({
      ...reopened,
      operationId: 'new-acquire',
      logicalCommandId: 'separate-opportunity',
    }),
  );
  confirmed(await next.close({ operationId: 'new-close', lease: newLease }));
}, 60_000);

it('stops work reads at the work cutoff while keeping finalization available', async () => {
  const { db, target } = await evaluationEmulator();
  const utc = Date.now();
  let now = 0;
  const storeRead = vi.fn<TransactionIo['readStep']>((ref) => ref.get());
  const store = createScreeningRepository(target, {
    now: () => now,
    utcNow: () => utc + now,
    signal: new AbortController().signal,
    io: {
      readStep: storeRead,
      runTransaction: (maxAttempts, work) =>
        db.runTransaction(work, { maxAttempts }),
    },
  });
  onTestFinished(() => store.dispose());
  const lease = confirmed(
    await store.acquire({
      operationId: 'acquire',
      ownerToken: 'owner',
      logicalCommandId: 'time-bound-command',
      commandLimit,
    }),
  );
  now = lease.commandDeadlineMs - 5_000;
  expect(await store.readAllowance('scope')).toBeNull();
  expect(
    await store.readCase({ campaignId: 'campaign', caseId: 'case' }),
  ).toBeNull();
  expect(storeRead).not.toHaveBeenCalled();
  confirmed(await store.close({ operationId: 'close-in-reserve', lease }));
}, 60_000);
