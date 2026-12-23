import {
  rankingDecisionsVersion,
  emptyScreeningCharge,
  screeningObservationV3Schema,
  screeningPhysicalReceiptV3Schema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningSettlementSchema as settlementSchema,
} from '@job-scout/core';
import {
  commandChargeAfter,
  reconcileQuota,
  trustworthyCredit,
} from './allowance.ts';
import type {
  ScreeningMemberDispositionV3,
  ScreeningMutation,
  ScreeningProofV3,
  ScreeningRepository,
  ScreeningSettleV3,
  ScreeningWorkRow,
} from './contracts.ts';
import {
  groupV3Schema,
  proofV3Schema,
  storeObservationV3,
  witnessBytesV3,
} from './documents-v3.ts';
import {
  ownerClaims,
  workSchema,
  type Command,
  type Owner,
  type Quota,
  type StoredAttempt,
} from './documents.ts';
import {
  reconcileScreeningMeter,
  reconcileScreeningSettlement,
} from './settlement.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

import { groupRetryScope } from './repository-eligibility.ts';
import type { DecisionsSettle, RankingSettle } from './contracts.ts';
import type { RankingProof } from '@job-scout/core';
import type { RankingOperations } from './ranking-repository.ts';
import type { DecisionsProof } from './ranking-decisions-records.ts';
import {
  attemptDocument,
  workView,
  type ScreeningRecords,
} from './repository-records.ts';
import {
  beforeProtectedCutoff,
  confirmedGroup,
  finalDeadline,
  retryMs,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';

export function createSettlementOperations(
  storage: ScreeningStorage,
  records: ScreeningRecords,
  ranking: RankingOperations,
) {
  const { controls, operations, utcNow, getCommand, documents, fence, ledger } =
    storage;
  const { ownerRef, commandRef, workRef, attemptRef, quotaRef } = documents;
  const { own, currentOwner } = fence;
  const { readQuota, quota } = ledger;
  const {
    exactWork,
    saveWork,
    currentAttempt,
    saveWorkV3,
    saveAttemptV3,
    readGroupRows,
    ownedGroup,
  } = records;

  function settleAttempt(
    input: DecisionsSettle,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  function settleAttempt(
    input: RankingSettle,
  ): Promise<ScreeningMutation<RankingProof>>;
  function settleAttempt(
    input: ScreeningSettleV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function settleAttempt(
    input: Parameters<ScreeningRepository['settleAttempt']>[0],
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  async function settleAttempt(
    input:
      | Parameters<ScreeningRepository['settleAttempt']>[0]
      | ScreeningSettleV3
      | RankingSettle
      | DecisionsSettle,
  ): Promise<
    ScreeningMutation<
      ScreeningWorkRow | ScreeningProofV3 | RankingProof | DecisionsProof
    >
  > {
    if (
      input.schemaVersion === 'ranking-v1' ||
      input.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.settle(input);
    }
    if (input.schemaVersion === 3) {
      return settleGroup(input);
    }
    const { lease, identity, attemptId, publicationAllowed, ...witnessInput } =
      input;
    const checked = settlementSchema.safeParse(input.settlement);
    if (!checked.success) {
      return { kind: 'refused', reason: 'invalid_settlement' } as const;
    }
    const settlement = checked.data;
    const result = await operations.mutate(
      'settle',
      input.operationId,
      { lease, identity, attemptId, ...witnessInput },
      workSchema,
      async (tx) => {
        const owner = await own(tx, lease, utcNow());
        const row = await exactWork(tx, identity);
        const attempt = await currentAttempt(tx, owner, row, attemptId);
        if (row.accepted || attempt.state !== 'authorized') {
          refuse('stale_attempt');
        }
        if (
          (settlement.delivery === 'unsent' &&
            (settlement.usage ||
              settlement.partialUsage ||
              settlement.metering ||
              settlement.observedStart)) ||
          (settlement.kind === 'accepted' &&
            (settlement.delivery !== 'responded' ||
              !same(settlement.decision.basis, row.identity.basis)))
        ) {
          refuse('invalid_settlement');
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        const balance = await quota(tx, attempt.scopeId);
        const utc = utcNow();
        currentOwner(owner, lease, utc);
        const mayPublish =
          !controls.signal.aborted &&
          controls.now() < (attempt.authorizationUntilMs ?? 0) &&
          (publicationAllowed?.() ?? true);
        const {
          quota: adjusted,
          completed,
          updated,
          command: updatedCommand,
        } = reconcileScreeningSettlement(
          row,
          attempt,
          settlement,
          balance,
          command,
          utc,
          mayPublish,
        );
        tx.put(quotaRef(attempt.scopeId), adjusted);
        tx.put(commandRef(lease.logicalCommandId), updatedCommand);
        tx.put(attemptRef(attemptId), attemptDocument(row, completed));
        tx.put(ownerRef, { ...owner, lastUtc: utc, claimed: null });
        saveWork(tx, updated);
        return updated;
      },
      {
        deadline: finalDeadline(lease),
        finalization:
          controls.now() >= workDeadline(lease) || controls.signal.aborted,
      },
    );
    if (result.kind === 'confirmed') {
      return { ...result, value: workView(result.value) };
    }
    return result;
  }

  async function settleGroup(input: ScreeningSettleV3) {
    const { lease, attemptId, group, publicationAllowed, ...evidence } = input;
    const checkedReceipt = screeningPhysicalReceiptV3Schema.safeParse(
      input.receipt,
    );
    const checkedItems = screeningObservationV3Schema
      .array()
      .max(2)
      .safeParse(input.observations);
    if (
      !checkedReceipt.success ||
      !checkedItems.success ||
      !groupV3Schema.safeParse(group).success ||
      !screeningRequestDigestSchema.safeParse(attemptId).success
    ) {
      return { kind: 'refused', reason: 'invalid_settlement' } as const;
    }
    const receipt = checkedReceipt.data;
    const observations = checkedItems.data;
    if (
      (receipt.envelope === null && observations.length !== 0) ||
      (receipt.envelope !== null &&
        observations.length !== group.members.length) ||
      observations.some((item, position) => {
        const member = group.members[position];
        return (
          item.id !== member?.localId ||
          (receipt.envelope === 'unsafe' &&
            (item.present ||
              item.rawOutcome !== null ||
              item.validation !== null)) ||
          (item.validation?.kind === 'ok' &&
            (item.rawOutcome !== item.validation.value.outcome ||
              item.validation.value.id !== member.localId ||
              !same(item.validation.value.basis, member.identity.basis)))
        );
      })
    ) {
      return { kind: 'refused', reason: 'invalid_settlement' } as const;
    }
    const publicationOpen = () =>
      controls.now() < workDeadline(lease) && !controls.signal.aborted;
    const finalization =
      !publicationOpen() ||
      operations.useProtectedGroupSettlement(lease) === true;
    const result = await operations.mutate(
      'settle-v3',
      input.operationId,
      { lease, attemptId, group, ...evidence },
      proofV3Schema,
      async (tx) => {
        const owner = await own(tx, lease, utcNow());
        const attempt = await ownedGroup(tx, owner, attemptId, input);
        if (attempt.state !== 'authorized') {
          refuse('stale_attempt');
        }
        const rows = await readGroupRows(tx, attempt);
        const command = await getCommand(tx, lease.logicalCommandId);
        const balance = await quota(tx, attempt.scopeId);
        const utc = utcNow();
        currentOwner(owner, lease, utc);
        const cooldown =
          receipt.status === 429 && receipt.retryAfterMs !== undefined
            ? screeningQuotaTimeSchema.safeParse(utc + receipt.retryAfterMs)
                .data
            : undefined;
        const metered = reconcileScreeningMeter(
          command,
          balance,
          attempt.meterFingerprint,
          attempt.charge,
          receipt.metering,
          receipt.delivery,
          utc,
          cooldown,
          receipt.status === 429 && cooldown === undefined,
        );
        const publish =
          publicationOpen() &&
          metered.trusted &&
          !balance.closed &&
          receipt.envelope === 'attributable' &&
          receipt.disposition === 'completed' &&
          receipt.terminal !== 'unproven' &&
          receipt.completion === 'evidenced' &&
          controls.now() < (attempt.authorizationUntilMs ?? 0) &&
          (publicationAllowed?.() ?? true) &&
          beforeProtectedCutoff(
            utcNow(),
            owner.active?.commandUtcDeadline ?? null,
          );
        const retryable =
          receipt.status === 429
            ? cooldown !== undefined
            : groupRetryScope(receipt) !== null;
        const outcomes: ScreeningMemberDispositionV3[] = [];
        for (const [position, row] of rows.entries()) {
          const pointer = row.participations.at(-1);
          if (pointer?.attemptId !== attemptId || row.accepted) {
            refuse('stale_attempt');
          }
          const observation = observations[position];
          const decision =
            publish && observation?.validation?.kind === 'ok'
              ? observation.validation.value
              : null;
          let disposition: ScreeningMemberDispositionV3 = 'unresolved';
          if (decision) {
            disposition = 'accepted';
          } else if (receipt.disposition === 'refused') {
            disposition = 'refused';
          } else if (receipt.envelope === 'unsafe') {
            disposition = 'unsafe';
          } else if (observation?.present === false) {
            disposition = 'missing';
          } else if (
            observation?.validation?.kind === 'unresolved' &&
            receipt.disposition === 'completed'
          ) {
            disposition = 'invalid';
          }
          outcomes.push(disposition);
          const entry = {
            ...pointer,
            disposition,
            ...(observation
              ? { observation: storeObservationV3(observation, !!decision) }
              : {}),
          };
          saveWorkV3(tx, {
            ...row,
            participations: [...row.participations.slice(0, -1), entry],
            accepted: decision
              ? { schemaVersion: 3, attemptId, position, decision }
              : null,
            nextEligibleAtMs:
              retryable && !decision && row.participations.length < 4
                ? Math.max(utc + retryMs, cooldown ?? 0)
                : null,
          });
        }
        const metering = {
          ...metered.settlement,
          unrepresentable: [...metered.settlement.unrepresentable],
        };
        saveAttemptV3(tx, { ...attempt, state: 'settled', receipt, metering });
        tx.put(commandRef(lease.logicalCommandId), metered.command);
        tx.put(quotaRef(attempt.scopeId), metered.quota);
        tx.put(ownerRef, { ...owner, lastUtc: utc, claimed: null });
        return {
          transition: 'settled',
          attemptId,
          outcomes,
        } satisfies ScreeningProofV3;
      },
      {
        deadline: finalDeadline(lease),
        finalization,
        witnessBytes: witnessBytesV3,
      },
    );
    if (result.kind === 'confirmed') {
      operations.noteGroupClaim(lease, false);
    }
    return confirmedGroup(result);
  }

  async function abandon(
    tx: ScreeningTransaction,
    owner: Owner,
    utc: number,
    command: Command,
  ) {
    const claims = ownerClaims(owner);
    const active = owner.active;
    if (claims.length === 0 || !active) {
      return command;
    }
    const rankingClaims = claims.filter(
      (claim) =>
        claim.schemaVersion === 'ranking-v1' ||
        claim.schemaVersion === rankingDecisionsVersion,
    );
    if (rankingClaims.length > 0 && rankingClaims.length === claims.length) {
      if (rankingClaims.length === 1) {
        const only = rankingClaims[0];
        if (!only) {
          return command;
        }
        return ranking.abandon(tx, owner, only.attemptId, utc, command);
      }
      return ranking.abandonMany(
        tx,
        owner,
        rankingClaims.map((claim) => claim.attemptId),
        utc,
        command,
      );
    }
    const claim = claims[0];
    if (!claim) {
      return command;
    }
    if (
      claim.schemaVersion === 'ranking-v1' ||
      claim.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.abandon(tx, owner, claim.attemptId, utc, command);
    }
    if (claim.schemaVersion === 3) {
      return abandonGroup(tx, owner, claim.attemptId, utc, command);
    }
    const row = documentValue(await tx.get(workRef(claim.workKey)), workSchema);
    if (!row) {
      refuse('invalid_storage');
    }
    const prior = await currentAttempt(tx, owner, row, claim.attemptId);
    if (prior.state === 'authorized') {
      const abandoned: StoredAttempt = {
        ...prior,
        state: 'settled',
        updatedAt: utc,
        settlement: {
          kind: 'retryable',
          delivery: 'possible',
          usage: null,
          rawOutcome: null,
        },
      };
      saveWork(tx, {
        ...row,
        attempts: [...row.attempts.slice(0, -1), abandoned],
        nextEligibleAtMs: utc + retryMs,
      });
      tx.put(attemptRef(prior.id), attemptDocument(row, abandoned));
      return command;
    }
    if (prior.state !== 'reserved') {
      refuse('invalid_storage');
    }
    const storedBalance = await tx.get(quotaRef(prior.scopeId));
    let balance: Quota | undefined;
    try {
      balance = readQuota(storedBalance, prior.scopeId);
    } catch {
      // Fencing can proceed without a credit when the old ledger is unusable.
    }
    let updated = command;
    if (balance && trustworthyCredit(balance, prior.meterFingerprint, utc)) {
      const adjusted = reconcileQuota(
        balance,
        prior.charge,
        emptyScreeningCharge,
        true,
        utc,
        undefined,
      );
      tx.put(quotaRef(prior.scopeId), adjusted);
      updated = commandChargeAfter(
        command,
        prior.charge,
        emptyScreeningCharge,
        true,
      );
    }
    saveWork(tx, { ...row, attempts: row.attempts.slice(0, -1) });
    return updated;
  }

  async function abandonGroup(
    tx: ScreeningTransaction,
    owner: Owner,
    attemptId: string,
    utc: number,
    command: Command,
  ): Promise<Command> {
    const attempt = await ownedGroup(tx, owner, attemptId);
    const rows = await readGroupRows(tx, attempt);
    if (attempt.state === 'authorized') {
      const receipt = {
        schemaVersion: 3,
        delivery: 'possible',
        observedStart: false,
        completion: 'unproven',
        envelope: null,
        disposition: 'transport_failure',
        metering: {
          kind: 'absent',
          exact: {},
          lowerBound: {},
          unrepresentable: [],
        },
      } as const;
      const metering = {
        ...receipt.metering,
        unrepresentable: [],
        reservation: attempt.charge,
        effectiveDebit: attempt.charge,
        uncertainLiability: attempt.charge,
      };
      saveAttemptV3(tx, {
        ...attempt,
        state: 'settled',
        receipt: {
          ...receipt,
          metering: { ...receipt.metering, unrepresentable: [] },
        },
        metering,
      });
      for (const row of rows) {
        const last = row.participations.at(-1);
        if (last?.attemptId !== attemptId) {
          refuse('invalid_storage');
        }
        saveWorkV3(tx, {
          ...row,
          participations: [
            ...row.participations.slice(0, -1),
            { ...last, disposition: 'unresolved' },
          ],
          nextEligibleAtMs:
            row.participations.length < 4 ? utc + retryMs : null,
        });
      }
      return command;
    }
    if (attempt.state !== 'reserved') {
      refuse('invalid_storage');
    }
    const storedBalance = await tx.get(quotaRef(attempt.scopeId));
    let balance: Quota | undefined;
    try {
      balance = readQuota(storedBalance, attempt.scopeId);
    } catch {
      // The exact preauthorization abandonment still removes provisional pointers.
    }
    let updated = command;
    if (balance && trustworthyCredit(balance, attempt.meterFingerprint, utc)) {
      tx.put(
        quotaRef(attempt.scopeId),
        reconcileQuota(
          balance,
          attempt.charge,
          emptyScreeningCharge,
          true,
          utc,
          undefined,
        ),
      );
      updated = commandChargeAfter(
        command,
        attempt.charge,
        emptyScreeningCharge,
        true,
      );
    }
    saveAttemptV3(tx, { ...attempt, state: 'abandoned' });
    for (const row of rows) {
      if (row.participations.at(-1)?.attemptId !== attemptId) {
        refuse('invalid_storage');
      }
      saveWorkV3(tx, {
        ...row,
        participations: row.participations.slice(0, -1),
      });
    }
    return updated;
  }

  return { settleAttempt, abandon };
}
