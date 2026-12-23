import { randomUUID } from 'node:crypto';
import {
  runGroqRankingAttemptV1,
  type GroqRankingAttemptV1,
  type PreparedGroqRankingAttemptV1,
} from '@job-scout/agent';
import {
  rankingVersion,
  type ScreeningAllowance,
  type RankingAnalysisIdentityV1,
} from '@job-scout/core';
import type {
  RankingAttemptRef,
  RankingCaseReadback,
  RankingRequestWitness,
  ScreeningLease,
  ScreeningRepository,
} from '@job-scout/firestore';
import { boundedEffect } from './durable/admission.ts';
import type {
  RankingCapability,
  RankingEffects,
} from './ranking-evaluation-contracts.ts';

export type UnrankedReason =
  | 'pending'
  | 'deferred'
  | 'refused'
  | 'invalid_response'
  | 'unavailable_ai'
  | 'timeout'
  | 'ambiguous_write'
  | 'stale_analysis';

export interface RankingWork {
  readonly identity: RankingAnalysisIdentityV1;
  readonly request: RankingRequestWitness;
  readonly prepared: PreparedGroqRankingAttemptV1;
  row: RankingCaseReadback;
}

export interface RankingWindow {
  readonly cutoff: number;
  readonly current: () => boolean;
  readonly verify: (
    identity: RankingAnalysisIdentityV1,
    deadline: number,
  ) => Promise<boolean>;
}

type RankingPacing =
  | { kind: 'ready'; allowanceUntilMs: number; due: number; deadline: number }
  | { kind: 'deferred'; nextEligibleAtMs?: number };

export async function rankingDispatchWindow(
  balance: ScreeningAllowance,
  eligibleAtMs: number,
  capabilityExpiresAtMs: number,
  effects: Pick<RankingEffects, 'now' | 'utcNow' | 'signal' | 'wait'>,
  window: Pick<RankingWindow, 'cutoff' | 'current'>,
  attemptTimeoutMs = 60_000,
): Promise<RankingPacing> {
  const { now, utcNow, signal } = effects;
  const allowanceUntilMs = Math.min(
    capabilityExpiresAtMs,
    ...balance.meters.map(({ endsAtMs }) => endsAtMs),
  );
  const due = Math.max(eligibleAtMs, balance.nextEligibleAtMs);
  const delay = Math.max(0, due - utcNow());
  if (!window.current() || due >= allowanceUntilMs) {
    return { kind: 'deferred' };
  }
  if (delay > 1_000 || now() + delay >= window.cutoff) {
    return { kind: 'deferred', nextEligibleAtMs: due };
  }
  if (delay > 0) {
    await boundedEffect(
      () => effects.wait(delay, signal),
      signal,
      window.cutoff - now(),
    );
  }
  const utc = utcNow();
  const deadline = Math.min(
    window.cutoff,
    now() + attemptTimeoutMs,
    now() + allowanceUntilMs - utc,
  );
  return { kind: 'ready', allowanceUntilMs, due, deadline };
}

type RankingOpportunity =
  | {
      reason: UnrankedReason;
      nextEligibleAtMs?: number;
      attemptId?: string;
      response?: GroqRankingAttemptV1 | null;
    }
  | (GroqRankingAttemptV1 & { attemptId: string; allowanceUntilMs: number });

export async function executeRankingOpportunity(
  work: RankingWork,
  capability: RankingCapability,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  effects: RankingEffects,
  window: RankingWindow,
): Promise<RankingOpportunity> {
  const { identity, request, prepared, row } = work;
  const { scopeId, ledgerGeneration } = capability;
  const { now, utcNow, signal } = effects;
  const balance = await repository.readAllowance(scopeId);
  if (balance?.generation !== ledgerGeneration || row.eligibleAtMs === null) {
    return { reason: 'deferred' } as const;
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
  if (deadline <= now() || !(await window.verify(identity, deadline))) {
    return { reason: 'stale_analysis' } as const;
  }
  const operationId = randomUUID();
  const binding = {
    schemaVersion: rankingVersion,
    participant: { identity, localId: 'p1' },
    request,
  } as const;
  const authority = { lease, scopeId, ledgerGeneration };
  const reserved = await repository.claimAndReserve({
    ...binding,
    ...authority,
    operationId,
    charge: prepared.charge,
  });
  if (reserved.kind !== 'confirmed' || !reserved.value.attemptId) {
    return {
      reason: reserved.kind === 'uncertain' ? 'ambiguous_write' : 'deferred',
    } as const;
  }
  const attempt: RankingAttemptRef = {
    ...binding,
    attemptId: reserved.value.attemptId,
  };
  const credential = await boundedEffect(
    effects.loadCredential,
    signal,
    deadline - now(),
  );
  const authorization: { outcome?: 'confirmed' | 'refused' | 'uncertain' } = {};
  const response = await runGroqRankingAttemptV1(prepared, {
    signal,
    now,
    credential,
    offlineTransport: effects.offlineTransport,
    executionDeadlineMs: deadline,
    cleanupDeadlineMs: Math.min(window.cutoff, deadline + 500),
    async authorizeAndStart(start) {
      if (!(await window.verify(identity, deadline))) {
        return;
      }
      const expectedCharge = prepared.charge;
      const authorized = await repository.markDispatchAuthorized({
        ...attempt,
        lease,
        operationId: operationId + '-authorize',
        expectedCharge,
        deadlineMs: deadline,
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
        !(await window.verify(identity, deadline))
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
          const currentUtc = utcNow();
          return (
            window.current() &&
            currentUtc < (authorized.value.authorizationUntilUtcMs ?? 0) &&
            currentUtc >= due &&
            balance.meters.every(
              ({ startsAtMs, endsAtMs }) =>
                startsAtMs <= currentUtc && currentUtc < endsAtMs,
            )
          );
        },
      });
    },
  });
  if (authorization.outcome === 'uncertain') {
    return {
      reason: 'ambiguous_write',
      attemptId: attempt.attemptId,
      response: null,
    } as const;
  }
  if (authorization.outcome !== 'confirmed') {
    return { reason: 'unavailable_ai' } as const;
  }
  const mayPublish =
    !!response.observation?.result &&
    (await window.verify(identity, window.cutoff));
  const settled = await repository.settleAttempt({
    ...attempt,
    lease,
    operationId: operationId + '-settle',
    receipt: {
      ...response.receipt,
      metering: {
        ...response.receipt.metering,
        unrepresentable: [...response.receipt.metering.unrepresentable],
      },
    },
    observation: response.observation,
    publicationAllowed: () => mayPublish && window.current(),
  });
  if (settled.kind !== 'confirmed') {
    return {
      reason: 'ambiguous_write',
      attemptId: attempt.attemptId,
      response,
    } as const;
  }
  return {
    attemptId: attempt.attemptId,
    receipt: response.receipt,
    observation: response.observation,
    allowanceUntilMs,
  } as const;
}
