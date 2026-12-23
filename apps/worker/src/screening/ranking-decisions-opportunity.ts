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
import { traceScreeningStep } from './runtime-settings.ts';

type Response = Awaited<ReturnType<typeof runRankingDecisionsAttemptV1>>;
type Outcome =
  | {
      reason: string;
      refusalReason?: string;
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
  options?: { readonly attemptTimeoutMs?: number; readonly trace?: boolean },
): Promise<Outcome> {
  const { scopeId, ledgerGeneration, meterBinding } = capability;
  const { now, utcNow, signal } = effects;
  const traceEnabled =
    options?.trace ??
    (process.env.JOBSCOUT_TRACE === '1' ||
      process.env.JOBSCOUT_TRACE === 'true');
  const balance = await repository.readAllowance(scopeId);
  if (balance?.generation !== ledgerGeneration || row.eligibleAtMs === null) {
    traceScreeningStep(
      traceEnabled,
      'opp.allowance:deferred',
      undefined,
      'genMatch=' +
        String(balance?.generation === ledgerGeneration) +
        ' eligibleAt=' +
        String(row.eligibleAtMs),
    );
    return { reason: 'deferred', refusalReason: 'allowance_unavailable' };
  }
  const timing = await rankingDispatchWindow(
    balance,
    row.eligibleAtMs,
    capability.expiresAtMs,
    effects,
    window,
    options?.attemptTimeoutMs,
  );
  if (timing.kind === 'deferred') {
    traceScreeningStep(
      traceEnabled,
      'opp.window:deferred',
      undefined,
      'nextEligibleAtMs=' + String(timing.nextEligibleAtMs ?? 'none'),
    );
    const { kind: _deferred, ...next } = timing;
    return { reason: 'deferred', refusalReason: 'window_deferred', ...next };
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
    const refusalReason =
      reserved.kind === 'refused' ? reserved.reason : undefined;
    traceScreeningStep(
      traceEnabled,
      'opp.reserve:failed',
      undefined,
      'kind=' +
        reserved.kind +
        (refusalReason ? ' reason=' + refusalReason : ''),
    );
    return {
      reason: reserved.kind === 'uncertain' ? 'ambiguous_write' : 'deferred',
      ...(refusalReason ? { refusalReason } : {}),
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
      if (authorized.kind !== 'confirmed') {
        traceScreeningStep(
          traceEnabled,
          'opp.authorize:failed',
          undefined,
          'kind=' +
            authorized.kind +
            (authorized.kind === 'refused'
              ? ' reason=' + authorized.reason
              : ''),
        );
        return;
      }
      if (
        !(await repository.confirmDispatch({
          ...attempt,
          ...authority,
          expectedCharge,
          deadlineMs: deadline,
        })) ||
        !(await window.verify(deadline))
      ) {
        traceScreeningStep(traceEnabled, 'opp.confirm:failed');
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
