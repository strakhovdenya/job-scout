import {
  createScreeningRepository,
  type ScreeningRepositoryControls,
} from '@job-scout/firestore';
import { expect, onTestFinished, vi } from 'vitest';
import { evaluationEmulator } from '../b1/evaluation-emulator.ts';
import { invoke } from '../ranking/evaluation.ts';
import {
  type campaign,
  ledgerGeneration,
  meterBinding,
  openingAllowance,
  scopeId,
  syntheticKey,
  utc,
  version,
} from './campaign.ts';
import { decisionsHttps, type CapturedPost } from './https.ts';

type Scenario = ReturnType<typeof campaign>;
type TransactionIo = NonNullable<ScreeningRepositoryControls['io']>;

export async function decisionsEvaluation(
  handle: (post: CapturedPost) => void | Promise<void>,
  requests = 4,
) {
  const { target, db } = await evaluationEmulator();
  const server = await decisionsHttps(handle);
  let elapsed = 0;
  let applicable = true;
  let continuity: 'current' | 'reset' = 'current';
  let loseSettlementAck = false;
  let denyMutations = false;
  let lostAcknowledgements = 0;
  const clock = { now: () => elapsed, utcNow: () => utc + elapsed };
  const io: TransactionIo = {
    async runTransaction(maxAttempts, callback) {
      if (denyMutations) {
        throw new Error('Synthetic store stopped confirming mutations');
      }
      const result = await db.runTransaction(callback, { maxAttempts });
      if (loseSettlementAck) {
        const settled = await db
          .collection('screeningAttempts')
          .where('state', '==', 'settled')
          .limit(1)
          .get();
        if (!settled.empty) {
          loseSettlementAck = false;
          lostAcknowledgements += 1;
          throw new Error('Synthetic lost settlement acknowledgement');
        }
      }
      return result;
    },
    readStep(ref) {
      return ref.get();
    },
  };
  const repo = createScreeningRepository(target, {
    ...clock,
    signal: new AbortController().signal,
  });
  onTestFinished(() => repo.dispose());
  const allowance = openingAllowance(requests);
  const enrollment = {
    schemaVersion: version,
    meterBinding,
    allowance,
    operationId: 'enroll-synthetic-gemini',
    verify: () => Promise.resolve(true),
  };
  expect(await repo.recoverAllowance(enrollment)).toMatchObject({
    kind: 'confirmed',
  });
  const loadCredential = vi.fn(() => Promise.resolve(syntheticKey));
  function effects({ inputs, profile, capability }: Scenario) {
    const signal: AbortSignal = new AbortController().signal;
    return {
      ...clock,
      io,
      signal,
      verifyTarget: () =>
        Promise.resolve({ ...target, store: { ...target.store, continuity } }),
      verifyCapability: () => Promise.resolve(capability),
      verifyApplicability: () => Promise.resolve(applicable),
      loadCredential,
      offlineTransport: server.transport,
      readInputs: () => Promise.resolve({ inputs, profile }),
      wait(ms: number, signal: AbortSignal) {
        signal.throwIfAborted();
        elapsed += ms;
        return Promise.resolve();
      },
    };
  }
  async function balance() {
    const observed = await repo.readAllowance(scopeId);
    if (observed?.generation !== ledgerGeneration) {
      throw new Error('Expected the verified synthetic Gemini allowance');
    }
    return Object.fromEntries(
      observed.meters.map(({ id, remaining }) => [id, remaining]),
    );
  }
  return {
    target,
    db,
    server,
    effects,
    loadCredential,
    balance,
    attempts: () => db.collection('screeningAttempts').get(),
    run(
      scenario: Scenario,
      logicalCommandId = scenario.command.logicalCommandId,
    ) {
      return invoke(
        { ...scenario.command, logicalCommandId },
        effects(scenario),
      );
    },
    advance(ms: number) {
      elapsed += ms;
    },
    invalidate() {
      applicable = false;
    },
    loseStore() {
      continuity = 'reset';
    },
    denyMutations() {
      denyMutations = true;
    },
    allowMutations() {
      denyMutations = false;
    },
    loseNextSettlementAck() {
      loseSettlementAck = true;
    },
    lostAcknowledgements: () => lostAcknowledgements,
  };
}
