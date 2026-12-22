import { randomUUID } from 'node:crypto';
import { runRankingDecisionsAttemptV1 } from '@job-scout/agent';
import {
  rankingDecisionsReceiptSchema,
  rankingDecisionsVersion,
  type DecisionsProof,
  type RankingDecisionsIdentity,
  type RankingDecisionsRequest,
  type ScreeningCharge,
} from '@job-scout/core';
import type {
  DecisionsCaseReadback,
  DecisionsAuthorize,
  DecisionsReserve,
  FixtureSourceAuthority,
  ScreeningLease,
  ScreeningMutation,
  ScreeningRepository,
} from '@job-scout/firestore';
import { boundedEffect } from './durable/admission.ts';
import type {
  DecisionsCapability,
  DecisionsEffects,
  DecisionsTransportChoice,
} from './ranking-evaluation-contracts.ts';
import { rankingDispatchWindow } from './ranking-opportunity.ts';

type Response = Awaited<ReturnType<typeof runRankingDecisionsAttemptV1>>;
type Outcome =
  | {
      reason: string;
      nextEligibleAtMs?: number;
      attemptId?: string;
      response?: Response;
    }
  | { attemptId: string; response: Response; allowanceUntilMs: number };

export async function executeDecisionsOpportunity(
  identity: RankingDecisionsIdentity,
  prepared: {
    readonly request: RankingDecisionsRequest;
    readonly charge: ScreeningCharge;
  },
  row: DecisionsCaseReadback,
  capability: Pick<
    DecisionsCapability,
    'scopeId' | 'ledgerGeneration' | 'meterBinding' | 'expiresAtMs'
  >,
  repository: Pick<
    ScreeningRepository,
    'readAllowance' | 'confirmDispatch' | 'settleAttempt'
  > & {
    claimAndReserve(
      input: DecisionsReserve,
    ): Promise<ScreeningMutation<DecisionsProof>>;
    markDispatchAuthorized(
      input: DecisionsAuthorize,
    ): Promise<ScreeningMutation<DecisionsProof>>;
  },
  lease: ScreeningLease,
  effects: Pick<
    DecisionsEffects,
    'now' | 'utcNow' | 'signal' | 'wait' | 'loadCredential'
  > &
    DecisionsTransportChoice,
  window: {
    cutoff: number;
    current: () => boolean;
    verify: (deadline: number) => Promise<boolean>;
  },
  source?: FixtureSourceAuthority,
): Promise<Outcome> {
  const { scopeId, ledgerGeneration, meterBinding } = capability;
  const { now, utcNow, signal } = effects;
  const balance = await repository.readAllowance(scopeId);
  if (balance?.generation !== ledgerGeneration || row.eligibleAtMs === null) {
    return { reason: 'deferred' };
  }
  const timing = await rankingDispatchWindow(
    balance,
    row.eligibleAtMs,
    capability.expiresAtMs,
    effects,
    window,
  );
  if (timing.kind === 'deferred') {
    const { kind: _deferred, ...next } = timing;
    return { reason: 'deferred', ...next };
  }
  const { allowanceUntilMs, due, deadline } = timing;
  if (deadline <= now() || !(await window.verify(deadline))) {
    return { reason: 'stale_analysis' };
  }

  const operationId = randomUUID();
  const binding = {
    schemaVersion: rankingDecisionsVersion,
    participant: { identity, localId: 'p1' },
    request: prepared.request,
    ...(source ? { source } : {}),
  } as const;
  const authority = { lease, scopeId, ledgerGeneration, meterBinding };
  const reserved = await repository.claimAndReserve({
    ...binding,
    ...authority,
    operationId,
    charge: prepared.charge,
  });
  if (reserved.kind !== 'confirmed' || !reserved.value.attemptId) {
    return {
      reason: reserved.kind === 'uncertain' ? 'ambiguous_write' : 'deferred',
    };
  }
  const attempt = { ...binding, attemptId: reserved.value.attemptId };
  const credential = await boundedEffect(
    effects.loadCredential,
    signal,
    deadline - now(),
  );
  const authorization: { outcome?: 'confirmed' | 'refused' | 'uncertain' } = {};
  const response = await runRankingDecisionsAttemptV1(prepared, {
    now,
    signal,
    credential,
    attemptId: attempt.attemptId,
    ...(effects.liveTransport
      ? { liveTransport: effects.liveTransport }
      : { offlineTransport: effects.offlineTransport }),
    executionDeadlineMs: deadline,
    cleanupDeadlineMs: Math.min(window.cutoff, deadline + 500),
    async authorizeAndStart(start) {
      if (!(await window.verify(deadline))) {
        return;
      }
      const expectedCharge = prepared.charge;
      const authorized = await repository.markDispatchAuthorized({
        ...attempt,
        lease,
        expectedCharge,
        deadlineMs: deadline,
        operationId: operationId + '-authorize',
      });
      authorization.outcome = authorized.kind;
      if (
        authorized.kind !== 'confirmed' ||
        !(await repository.confirmDispatch({
          ...attempt,
          ...authority,
          expectedCharge,
          deadlineMs: deadline,
        })) ||
        !(await window.verify(deadline))
      ) {
        return;
      }
      start({
        signal,
        expiresAtMs: Math.min(
          deadline,
          authorized.value.authorizationUntilMs ?? 0,
        ),
        isCurrent: () => {
          const utc = utcNow();
          return (
            window.current() &&
            utc >= due &&
            utc < (authorized.value.authorizationUntilUtcMs ?? 0) &&
            balance.meters.every(
              ({ startsAtMs, endsAtMs }) => startsAtMs <= utc && utc < endsAtMs,
            )
          );
        },
      });
    },
  });
  if (authorization.outcome === 'uncertain') {
    return { reason: 'ambiguous_write', attemptId: attempt.attemptId };
  }
  if (authorization.outcome !== 'confirmed') {
    return { reason: 'unavailable_ai' };
  }
  const mayPublish =
    !!response.observation?.result && (await window.verify(window.cutoff));
  const physical = rankingDecisionsReceiptSchema.safeParse({
    ...response.receipt,
    metering: {
      ...response.receipt.metering,
      unrepresentable: [...response.receipt.metering.unrepresentable],
    },
  });
  if (!physical.success) {
    return {
      reason: 'ambiguous_write',
      attemptId: attempt.attemptId,
      response,
    };
  }
  const settled = await repository.settleAttempt({
    ...attempt,
    lease,
    operationId: operationId + '-settle',
    receipt: physical.data,
    observation: response.observation,
    publicationAllowed: () => mayPublish && window.current(),
  });
  if (settled.kind !== 'confirmed') {
    return {
      reason: 'ambiguous_write',
      attemptId: attempt.attemptId,
      response,
    };
  }
  return { attemptId: attempt.attemptId, response, allowanceUntilMs };
}
