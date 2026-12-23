import {
  rankingDecisionsVersion,
  screeningAttemptSchema as attemptSchema,
  hashIngestionJson,
  screeningRequestDigestSchema,
} from '@job-scout/core';
import { meterFingerprint, windowCutoff } from './allowance.ts';
import type { DecisionsAuthorize, RankingAuthorize } from './contracts.ts';
import type { RankingProof } from '@job-scout/core';
import type { RankingOperations } from './ranking-repository.ts';
import type { DecisionsProof } from './ranking-decisions-records.ts';
import type {
  ScreeningAttempt,
  ScreeningAuthorizeV3,
  ScreeningConfirmV3,
  ScreeningMutation,
  ScreeningProofV3,
  ScreeningRepository,
} from './contracts.ts';
import {
  attemptDocumentV3Schema,
  groupV3Schema,
  proofV3Schema,
} from './documents-v3.ts';
import {
  attemptDocumentSchema,
  findClaim,
  ownerSchema,
  type StoredAttempt,
} from './documents.ts';
import { documentValue, refuse } from './transactions.ts';

import {
  attemptDocument,
  publicAttempt,
  type ScreeningRecords,
} from './repository-records.ts';
import {
  beforeProtectedCutoff,
  confirmedGroup,
  dispatchWindowEnd,
  groupOptions,
  retryMs,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';
export function createDispatchOperations(
  storage: ScreeningStorage,
  records: ScreeningRecords,
  ranking: RankingOperations,
) {
  const { controls, operations, utcNow, getCommand, documents, fence, ledger } =
    storage;
  const { ownerRef, workKey, attemptRef, quotaRef } = documents;
  const { own, currentOwner } = fence;
  const { readQuota, quota } = ledger;
  const {
    exactWork,
    saveWork,
    currentAttempt,
    saveAttemptV3,
    readGroupRows,
    matchesGroup,
    ownedGroup,
  } = records;

  function markDispatchAuthorized(
    input: DecisionsAuthorize,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  function markDispatchAuthorized(
    input: RankingAuthorize,
  ): Promise<ScreeningMutation<RankingProof>>;
  function markDispatchAuthorized(
    input: ScreeningAuthorizeV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function markDispatchAuthorized(
    input: Parameters<ScreeningRepository['markDispatchAuthorized']>[0],
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  async function markDispatchAuthorized(
    input:
      | Parameters<ScreeningRepository['markDispatchAuthorized']>[0]
      | ScreeningAuthorizeV3
      | RankingAuthorize
      | DecisionsAuthorize,
  ): Promise<
    ScreeningMutation<
      ScreeningAttempt | ScreeningProofV3 | RankingProof | DecisionsProof
    >
  > {
    if (
      input.schemaVersion === 'ranking-v1' ||
      input.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.authorize(input);
    }
    if (input.schemaVersion === 3) {
      return authorizeGroup(input);
    }
    const { lease, identity, attemptId } = input;
    return operations.mutate(
      'authorize',
      input.operationId,
      input,
      attemptSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const row = await exactWork(tx, identity);
        const attempt = await currentAttempt(tx, owner, row, attemptId);
        if (attempt.state !== 'reserved' || row.accepted) {
          refuse('stale_attempt');
        }
        const balance = await quota(tx, attempt.scopeId);
        const command = await getCommand(tx, lease.logicalCommandId);
        const end = dispatchWindowEnd(
          balance,
          command,
          attempt.meterFingerprint,
          utc,
        );
        const authorizationUntilMs = Math.min(
          workDeadline(lease),
          controls.now() + end - utc,
        );
        const authorized: StoredAttempt = {
          ...attempt,
          state: 'authorized',
          updatedAt: utc,
          authorizationUntilMs,
        };
        tx.put(quotaRef(attempt.scopeId), {
          ...balance,
          lastUtc: utc,
          allowance: { ...balance.allowance, nextEligibleAtMs: utc + retryMs },
        });
        tx.put(attemptRef(attemptId), attemptDocument(row, authorized));
        tx.put(ownerRef, { ...owner, lastUtc: utc });
        saveWork(tx, {
          ...row,
          attempts: [...row.attempts.slice(0, -1), authorized],
        });
        return publicAttempt(authorized);
      },
      {
        deadline: Math.min(workDeadline(lease), input.deadlineMs ?? Infinity),
        replay: async (tx) => {
          const utc = utcNow();
          const owner = await own(tx, lease, utc);
          const row = await exactWork(tx, identity);
          const attempt = await currentAttempt(tx, owner, row, attemptId);
          const balance = await quota(tx, attempt.scopeId);
          windowCutoff(balance, utc);
          if (
            attempt.state !== 'authorized' ||
            controls.now() >= (attempt.authorizationUntilMs ?? 0) ||
            meterFingerprint(balance) !== attempt.meterFingerprint
          ) {
            refuse('stale_attempt');
          }
        },
      },
    );
  }

  async function confirmDispatch(
    input: Parameters<ScreeningRepository['confirmDispatch']>[0],
  ) {
    if (
      input.schemaVersion === 'ranking-v1' ||
      input.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.confirm(input);
    }
    if (input.schemaVersion === 3) {
      return confirmGroup(input);
    }
    const { lease, attemptId, identity, scopeId, ledgerGeneration } = input;
    const deadline = Math.min(
      workDeadline(lease),
      input.deadlineMs ?? Infinity,
    );
    try {
      if (controls.signal.aborted || !operations.hasLease(lease)) {
        return false;
      }
      const [ownerRead, attemptRead, meterRead] = await Promise.all([
        operations.read(ownerRef, deadline),
        operations.read(attemptRef(attemptId), deadline),
        operations.read(quotaRef(scopeId), deadline),
      ]);
      const utc = utcNow();
      const owner = currentOwner(
        documentValue(ownerRead, ownerSchema),
        lease,
        utc,
      );
      const journal = documentValue(attemptRead, attemptDocumentSchema);
      const balance = readQuota(meterRead, scopeId);
      const attempt = journal?.entry;
      windowCutoff(balance, utc);
      const claim = findClaim(owner, attemptId);
      return (
        claim?.workKey === workKey(identity) &&
        claim.attemptId === attemptId &&
        claim.scopeId === scopeId &&
        journal?.workIdentity === hashIngestionJson(identity) &&
        attempt?.id === attemptId &&
        attempt.state === 'authorized' &&
        attempt.ownerGeneration === owner.generation &&
        attempt.ledgerGeneration === ledgerGeneration &&
        balance.allowance.generation === ledgerGeneration &&
        meterFingerprint(balance) === attempt.meterFingerprint &&
        beforeProtectedCutoff(utc, owner.active?.commandUtcDeadline ?? null) &&
        controls.now() < (attempt.authorizationUntilMs ?? 0) &&
        !controls.signal.aborted
      );
    } catch {
      return false;
    }
  }

  async function authorizeGroup(input: ScreeningAuthorizeV3) {
    const { lease, attemptId } = input;
    if (
      !groupV3Schema.safeParse(input.group).success ||
      !screeningRequestDigestSchema.safeParse(attemptId).success
    ) {
      return { kind: 'refused', reason: 'invalid_group' } as const;
    }
    const deadline = Math.min(
      input.deadlineMs ?? Infinity,
      workDeadline(lease),
    );
    const result = await operations.mutate(
      'authorize-v3',
      input.operationId,
      input,
      proofV3Schema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const attempt = await ownedGroup(tx, owner, attemptId, input);
        if (
          attempt.state !== 'reserved' ||
          !operations.canFinalizeGroup(lease) ||
          (input.expectedCharge && !same(input.expectedCharge, attempt.charge))
        ) {
          refuse('stale_attempt');
        }
        await readGroupRows(tx, attempt);
        const balance = await quota(tx, attempt.scopeId);
        const command = await getCommand(tx, lease.logicalCommandId);
        const authorizationUntilUtcMs = dispatchWindowEnd(
          balance,
          command,
          attempt.meterFingerprint,
          utc,
        );
        const now = controls.now();
        const authorizationUntilMs = Math.floor(
          Math.min(deadline, now + authorizationUntilUtcMs - utc),
        );
        if (authorizationUntilMs <= now) {
          refuse('time_limit');
        }
        tx.put(quotaRef(attempt.scopeId), {
          ...balance,
          lastUtc: utc,
          allowance: { ...balance.allowance, nextEligibleAtMs: utc + retryMs },
        });
        tx.put(ownerRef, { ...owner, lastUtc: utc });
        saveAttemptV3(tx, {
          ...attempt,
          state: 'authorized',
          authorizationUntilMs,
        });
        return {
          transition: 'authorized',
          attemptId,
          authorizationUntilMs,
          authorizationUntilUtcMs,
        } satisfies ScreeningProofV3;
      },
      {
        ...groupOptions(lease),
        deadline,
        replay: async (tx) => {
          const utc = utcNow();
          const owner = await own(tx, lease, utc);
          const attempt = await ownedGroup(tx, owner, attemptId, input);
          const balance = await quota(tx, attempt.scopeId);
          windowCutoff(balance, utc);
          if (
            attempt.state !== 'authorized' ||
            !beforeProtectedCutoff(
              utc,
              owner.active?.commandUtcDeadline ?? null,
            ) ||
            (input.expectedCharge &&
              !same(input.expectedCharge, attempt.charge)) ||
            controls.now() >= (attempt.authorizationUntilMs ?? 0) ||
            meterFingerprint(balance) !== attempt.meterFingerprint
          ) {
            refuse('stale_attempt');
          }
        },
      },
    );
    return confirmedGroup(result);
  }

  async function confirmGroup(input: ScreeningConfirmV3) {
    const { attemptId, scopeId, lease, ledgerGeneration } = input;
    const deadline = Math.min(
      workDeadline(lease),
      input.deadlineMs ?? Infinity,
    );
    try {
      if (
        !operations.hasLease(lease) ||
        controls.signal.aborted ||
        !screeningRequestDigestSchema.safeParse(attemptId).success ||
        !groupV3Schema.safeParse(input.group).success
      ) {
        return false;
      }
      const tx = {
        get: (ref: Parameters<typeof operations.read>[0]) =>
          operations.read(ref, deadline),
      };
      const stored = documentValue(
        await tx.get(attemptRef(attemptId)),
        attemptDocumentV3Schema,
      );
      if (
        stored?.state !== 'authorized' ||
        !matchesGroup(stored, input) ||
        (input.expectedCharge && !same(input.expectedCharge, stored.charge))
      ) {
        return false;
      }
      await readGroupRows(tx, stored);
      const balance = readQuota(await tx.get(quotaRef(scopeId)), scopeId);
      const ownerRead = documentValue(await tx.get(ownerRef), ownerSchema);
      const utc = utcNow();
      const owner = currentOwner(ownerRead, lease, utc);
      windowCutoff(balance, utc);
      const claim = findClaim(owner, attemptId);
      return (
        claim?.schemaVersion === 3 &&
        claim.attemptId === attemptId &&
        claim.scopeId === scopeId &&
        stored.scopeId === scopeId &&
        stored.ownerGeneration === owner.generation &&
        stored.logicalCommandId === lease.logicalCommandId &&
        stored.ledgerGeneration === ledgerGeneration &&
        balance.allowance.generation === ledgerGeneration &&
        meterFingerprint(balance) === stored.meterFingerprint &&
        beforeProtectedCutoff(utc, owner.active?.commandUtcDeadline ?? null) &&
        controls.now() < (stored.authorizationUntilMs ?? 0) &&
        !controls.signal.aborted
      );
    } catch {
      return false;
    }
  }

  return { markDispatchAuthorized, confirmDispatch };
}
