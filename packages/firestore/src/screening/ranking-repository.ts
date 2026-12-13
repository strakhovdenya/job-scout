import type {
  RankingAttemptRef,
  RankingAuthorize,
  RankingBinding,
  RankingConfirm,
  RankingRead,
  RankingRegister,
  RankingReserve,
  RankingSettle,
} from './contracts.ts';
import {
  emptyScreeningCharge,
  hashIngestionJson,
  rankingAnalysisIdentitySchema,
  rankingVersion,
  screeningBoundSchema,
  screeningHash,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  type RankingReceipt,
} from '@job-scout/core';
import {
  commandChargeAfter,
  meterFingerprint,
  reconcileQuota,
  reserveQuota,
  trustworthyCredit,
  windowCutoff,
} from './allowance.ts';
import {
  commandSchema,
  ownerSchema,
  type Command,
  type Owner,
} from './documents.ts';
import { witnessBytesV3 } from './documents-v3.ts';
import {
  rankingAttemptSchema,
  rankingParticipantSchema,
  rankingProofSchema,
  rankingReceiptSchema,
  rankingRequestSchema,
  rankingSettlementObservationSchema,
  rankingWorkSchema,
  validRankingInput,
  verifyRankingHeadroom,
  type RankingAttempt,
  type RankingProof,
  type RankingWorkRow,
} from './ranking-records.ts';
import { groupRetryScope, nextCommandMs } from './repository-eligibility.ts';
import {
  beforeProtectedCutoff,
  dispatchWindowEnd,
  reserveCommandDebit,
  finalDeadline,
  groupOptions,
  retryMs,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';
import { reconcileScreeningMeter } from './settlement.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

const proofSchema = rankingProofSchema.nullable();
const absent: RankingReceipt['metering'] = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
};
const lostReceipt = {
  delivery: 'possible',
  observedStart: false,
  completion: 'unproven',
  envelope: null,
  disposition: 'transport_failure',
  metering: absent,
  terminal: 'unproven',
} satisfies RankingReceipt;
const invalidBinding = {
  kind: 'refused',
  reason: 'invalid_ranking_binding',
} as const;

function proof(
  transition: RankingProof['transition'],
  fields: Omit<RankingProof, 'schemaVersion' | 'transition'>,
): RankingProof {
  return { schemaVersion: rankingVersion, transition, ...fields };
}

function retryScope(receipt: RankingReceipt) {
  return groupRetryScope({ ...receipt, schemaVersion: 3 });
}

function eligibility(
  row: RankingWorkRow,
  logicalCommandId: string,
  last: RankingAttempt | null,
  previous: Command | null,
) {
  if (
    row.accepted ||
    row.participations.length >= 4 ||
    row.participations.filter(
      (entry) => entry.logicalCommandId === logicalCommandId,
    ).length >= 2
  ) {
    return null;
  }
  const entry = row.participations.at(-1);
  if (!entry) {
    return 0;
  }
  if (
    !last?.receipt ||
    last.id !== entry.attemptId ||
    row.nextEligibleAtMs === null
  ) {
    return null;
  }
  const retry = retryScope(last.receipt);
  if (
    retry === null ||
    (last.receipt.status === 429 && last.receipt.retryAfterMs === undefined)
  ) {
    return null;
  }
  if (entry.logicalCommandId === logicalCommandId) {
    return retry === 'command' ? row.nextEligibleAtMs : null;
  }
  return previous
    ? (screeningQuotaTimeSchema.safeParse(
        Math.max(
          row.nextEligibleAtMs,
          (previous.lastClosedAt ?? previous.deadline) + nextCommandMs,
        ),
      ).data ?? null)
    : null;
}

export function createRankingOperations(
  storage: ScreeningStorage,
  enabled: boolean,
) {
  const {
    namespace,
    controls,
    operations,
    utcNow,
    getCommand,
    documents,
    fence,
    ledger,
    storeIdentity,
  } = storage;
  const { ownerRef, workRef, attemptRef, quotaRef, commandRef } = documents;
  const { own, currentOwner } = fence;
  const { quota, readQuota } = ledger;
  const keyOf = (identity: RankingRead['identity']) =>
    hashIngestionJson([namespace, rankingVersion, identity]);

  function validIdentity(identity: RankingRead['identity']) {
    return (
      enabled &&
      rankingAnalysisIdentitySchema.safeParse(identity).success &&
      identity.datasetId === storeIdentity.datasetId
    );
  }

  function validBinding(input: RankingBinding) {
    return (
      rankingParticipantSchema.safeParse(input.participant).success &&
      validIdentity(input.participant.identity) &&
      rankingRequestSchema.safeParse(input.request).success &&
      input.participant.identity.descriptorSha256 ===
        input.request.descriptorSha256
    );
  }

  function saveWork(
    tx: ScreeningTransaction,
    key: string,
    row: RankingWorkRow,
  ) {
    if (!rankingWorkSchema.safeParse(row).success) {
      refuse('invalid_ranking_work');
    }
    tx.put(workRef(key), row);
  }

  function saveAttempt(tx: ScreeningTransaction, attempt: RankingAttempt) {
    if (!rankingAttemptSchema.safeParse(attempt).success) {
      refuse('invalid_ranking_attempt');
    }
    tx.put(attemptRef(attempt.id), attempt);
  }

  type Reader = Pick<ScreeningTransaction, 'get'>;
  async function readWork(tx: Reader, key: string) {
    const row = documentValue(await tx.get(workRef(key)), rankingWorkSchema);
    if (!row || keyOf(row.identity) !== key || !validIdentity(row.identity)) {
      refuse('work_unavailable');
    }
    return row;
  }

  async function readAttempt(tx: Reader, id: string) {
    const attempt = documentValue(
      await tx.get(attemptRef(id)),
      rankingAttemptSchema,
    );
    if (attempt?.id !== id) {
      refuse('attempt_unavailable');
    }
    return attempt;
  }

  function matchesRow(
    row: RankingWorkRow,
    attempt: RankingAttempt,
    index = attempt.ordinal - 1,
  ) {
    const entry = row.participations[index];
    return (
      attempt.workKey === keyOf(row.identity) &&
      attempt.identityDigest === hashIngestionJson(row.identity) &&
      attempt.request.descriptorSha256 === row.identity.descriptorSha256 &&
      entry?.attemptId === attempt.id &&
      entry.ordinal === attempt.ordinal &&
      entry.logicalCommandId === attempt.logicalCommandId &&
      (attempt.state === 'settled') === (entry.disposition !== undefined) &&
      (entry.observation ? hashIngestionJson(entry.observation) : undefined) ===
        attempt.observationDigest &&
      (entry.disposition !== 'accepted' ||
        (attempt.receipt?.terminal === 'verified' &&
          attempt.receipt.completion === 'evidenced' &&
          attempt.receipt.disposition === 'completed' &&
          attempt.receipt.delivery === 'responded' &&
          attempt.receipt.envelope === 'attributable' &&
          !!attempt.receipt.receiptDigest &&
          attempt.metering?.kind === 'reliable'))
    );
  }

  async function owned(
    tx: Reader,
    owner: Owner,
    id: string,
    binding?: RankingAttemptRef,
  ) {
    const claim = owner.claimed;
    if (
      claim?.schemaVersion !== rankingVersion ||
      claim.attemptId !== id ||
      !owner.active
    ) {
      refuse('stale_attempt');
    }
    const attempt = await readAttempt(tx, id);
    const row = await readWork(tx, attempt.workKey);
    if (
      !matchesRow(row, attempt) ||
      row.participations.at(-1)?.attemptId !== id ||
      owner.generation !== attempt.ownerGeneration ||
      owner.active.logicalCommandId !== attempt.logicalCommandId ||
      claim.scopeId !== attempt.scopeId ||
      (binding &&
        (!same(binding.request, attempt.request) ||
          !same(binding.participant.identity, row.identity)))
    ) {
      refuse('stale_attempt');
    }
    return { attempt, row };
  }

  async function register(input: RankingRegister) {
    const { identity, rankingInputText, lease } = input;
    if (
      !validIdentity(identity) ||
      typeof rankingInputText !== 'string' ||
      !validRankingInput(rankingInputText, identity.inputSha256)
    ) {
      return invalidBinding;
    }
    const key = keyOf(identity);
    return operations.mutate(
      'register-ranking-v1',
      input.operationId,
      input,
      rankingProofSchema,
      async (tx) => {
        await own(tx, lease, utcNow());
        const current = await tx.get(workRef(key));
        if (current.exists) {
          const row = documentValue(current, rankingWorkSchema);
          if (
            !row ||
            !same(row.identity, identity) ||
            row.rankingInputText !== rankingInputText
          ) {
            refuse('work_identity_mismatch');
          }
        } else {
          const row: RankingWorkRow = {
            schemaVersion: rankingVersion,
            identity,
            rankingInputText,
            participations: [],
            accepted: null,
            nextEligibleAtMs: null,
          };
          verifyRankingHeadroom(row);
          saveWork(tx, key, row);
        }
        return proof('registered', { workKey: key });
      },
      groupOptions(lease),
    );
  }

  async function readCase(input: RankingRead) {
    if (!validIdentity(input.identity)) {
      return null;
    }
    try {
      return await operations.readSnapshot(async (tx) => {
        const row = await readWork(tx, keyOf(input.identity));
        const attempts: RankingAttempt[] = [];
        for (const { attemptId } of row.participations) {
          const attempt = await readAttempt(tx, attemptId);
          if (!matchesRow(row, attempt)) {
            return null;
          }
          attempts.push(attempt);
        }
        const last = attempts.at(-1) ?? null;
        const current = input.forLogicalCommand;
        let eligibleAtMs = row.nextEligibleAtMs;
        if (current !== undefined) {
          const previous =
            last && last.logicalCommandId !== current
              ? documentValue(
                  await tx.get(commandRef(last.logicalCommandId)),
                  commandSchema,
                )
              : null;
          eligibleAtMs = eligibility(row, current, last, previous);
        }
        return { ...row, attempts, eligibleAtMs };
      });
    } catch {
      return null;
    }
  }

  async function reserve(input: RankingReserve) {
    const { lease, scopeId, ledgerGeneration, charge } = input;
    if (
      !validBinding(input) ||
      !screeningBoundSchema.safeParse(charge).success ||
      charge.requests !== 1 ||
      charge.completionTokens !== 1_200 ||
      charge.inputTokens <= 0 ||
      !screeningQuotaIdSchema.safeParse(scopeId).success ||
      !screeningQuotaIdSchema.safeParse(ledgerGeneration).success ||
      !operations.canFinalizeGroup(lease)
    ) {
      return invalidBinding;
    }
    const key = keyOf(input.participant.identity);
    const result = await operations.mutate(
      'reserve-ranking-v1',
      input.operationId,
      input,
      proofSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        if (owner.claimed || !operations.canFinalizeGroup(lease)) {
          refuse('work_unavailable');
        }
        const row = await readWork(tx, key);
        verifyRankingHeadroom(row);
        const previous = row.participations.at(-1);
        const last = previous
          ? await readAttempt(tx, previous.attemptId)
          : null;
        if (last && !matchesRow(row, last)) {
          refuse('work_unavailable');
        }
        const priorCommand =
          last && last.logicalCommandId !== lease.logicalCommandId
            ? await getCommand(tx, last.logicalCommandId)
            : null;
        const due = eligibility(
          row,
          lease.logicalCommandId,
          last,
          priorCommand,
        );
        if (due === null || utc < due) {
          refuse('retry_deferred');
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        const debit = reserveCommandDebit(command, charge, utc);
        const balance = await quota(tx, scopeId);
        if (balance.allowance.generation !== ledgerGeneration) {
          refuse('quota_unavailable');
        }
        const reserved = reserveQuota(balance, charge, utc);
        if (!reserved) {
          return null;
        }
        const id = hashIngestionJson([
          namespace,
          rankingVersion,
          key,
          lease.generation,
          input.operationId,
        ]);
        const ordinal = row.participations.length + 1;
        saveAttempt(tx, {
          schemaVersion: rankingVersion,
          id,
          workKey: key,
          identityDigest: hashIngestionJson(row.identity),
          ordinal,
          logicalCommandId: lease.logicalCommandId,
          ownerGeneration: owner.generation,
          scopeId,
          ledgerGeneration,
          charge,
          request: input.request,
          meterFingerprint: meterFingerprint(balance),
          state: 'reserved',
        });
        saveWork(tx, key, {
          ...row,
          nextEligibleAtMs: null,
          participations: [
            ...row.participations,
            {
              ordinal,
              attemptId: id,
              logicalCommandId: lease.logicalCommandId,
              localId: 'p1',
            },
          ],
        });
        tx.put(commandRef(lease.logicalCommandId), { ...command, debit });
        tx.put(quotaRef(scopeId), reserved);
        tx.put(ownerRef, {
          ...owner,
          claimed: { schemaVersion: rankingVersion, scopeId, attemptId: id },
          lastUtc: utc,
        });
        return proof('reserved', { attemptId: id });
      },
      groupOptions(lease),
    );
    if (result.kind === 'confirmed') {
      if (!result.value) {
        return { kind: 'refused', reason: 'quota_exhausted' } as const;
      }
      operations.noteGroupClaim(lease, true);
      return { kind: 'confirmed', value: result.value } as const;
    }
    if (result.kind === 'uncertain') {
      operations.noteGroupClaim(lease, true);
    }
    return result;
  }

  async function authorize(input: RankingAuthorize) {
    const { lease, attemptId, expectedCharge } = input;
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !screeningBoundSchema.safeParse(expectedCharge).success
    ) {
      return invalidBinding;
    }
    const deadline = Math.min(
      input.deadlineMs ?? Infinity,
      workDeadline(lease),
    );
    return operations.mutate(
      'authorize-ranking-v1',
      input.operationId,
      input,
      rankingProofSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const { attempt } = await owned(tx, owner, attemptId, input);
        if (
          attempt.state !== 'reserved' ||
          !same(attempt.charge, expectedCharge) ||
          !operations.canFinalizeGroup(lease)
        ) {
          refuse('stale_attempt');
        }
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
        saveAttempt(tx, {
          ...attempt,
          state: 'authorized',
          authorizationUntilMs,
          authorizationUntilUtcMs,
        });
        tx.put(ownerRef, { ...owner, lastUtc: utc });
        tx.put(quotaRef(attempt.scopeId), {
          ...balance,
          lastUtc: utc,
          allowance: { ...balance.allowance, nextEligibleAtMs: utc + retryMs },
        });
        return proof('authorized', {
          attemptId,
          authorizationUntilMs,
          authorizationUntilUtcMs,
        });
      },
      {
        ...groupOptions(lease),
        deadline,
        replay: async (tx) => {
          const utc = utcNow();
          const owner = await own(tx, lease, utc);
          const { attempt } = await owned(tx, owner, attemptId, input);
          const balance = await quota(tx, attempt.scopeId);
          windowCutoff(balance, utc);
          if (
            attempt.state !== 'authorized' ||
            !same(expectedCharge, attempt.charge) ||
            meterFingerprint(balance) !== attempt.meterFingerprint ||
            controls.now() >= (attempt.authorizationUntilMs ?? 0)
          ) {
            refuse('stale_attempt');
          }
        },
      },
    );
  }

  async function confirm(input: RankingConfirm) {
    const cancelled = () => controls.signal.aborted;
    const { lease, attemptId, scopeId, ledgerGeneration, expectedCharge } =
      input;
    const deadline = Math.min(
      input.deadlineMs ?? Infinity,
      workDeadline(lease),
    );
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !screeningQuotaIdSchema.safeParse(scopeId).success ||
      !screeningBoundSchema.safeParse(expectedCharge).success ||
      !operations.hasLease(lease) ||
      cancelled()
    ) {
      return false;
    }
    try {
      const tx = {
        get: (ref: Parameters<typeof operations.read>[0]) =>
          operations.read(ref, deadline),
      };
      const owner = currentOwner(
        documentValue(await tx.get(ownerRef), ownerSchema),
        lease,
        utcNow(),
      );
      const { attempt } = await owned(tx, owner, attemptId, input);
      const balance = readQuota(await tx.get(quotaRef(scopeId)), scopeId);
      const freshOwner = currentOwner(
        documentValue(await tx.get(ownerRef), ownerSchema),
        lease,
        utcNow(),
      );
      const utc = utcNow();
      windowCutoff(balance, utc);
      return (
        same(freshOwner.claimed, owner.claimed) &&
        !cancelled() &&
        attempt.state === 'authorized' &&
        attempt.scopeId === scopeId &&
        attempt.ledgerGeneration === ledgerGeneration &&
        balance.allowance.generation === ledgerGeneration &&
        attempt.meterFingerprint === meterFingerprint(balance) &&
        same(attempt.charge, expectedCharge) &&
        utc < (attempt.authorizationUntilUtcMs ?? 0) &&
        controls.now() < (attempt.authorizationUntilMs ?? 0) &&
        beforeProtectedCutoff(
          utc,
          freshOwner.active?.commandUtcDeadline ?? null,
        )
      );
    } catch {
      return false;
    }
  }

  function storeSettlement(
    tx: ScreeningTransaction,
    row: RankingWorkRow,
    attempt: RankingAttempt,
    receipt: RankingReceipt,
    metering: NonNullable<RankingAttempt['metering']>,
    observation: RankingWorkRow['participations'][number]['observation'],
    acceptedScore: number | null,
    eligibleAt: number | null,
  ) {
    const last = row.participations.at(-1);
    if (last?.attemptId !== attempt.id) {
      refuse('stale_attempt');
    }
    saveAttempt(tx, {
      ...attempt,
      state: 'settled',
      receipt,
      metering,
      ...(observation
        ? { observationDigest: hashIngestionJson(observation) }
        : {}),
    });
    saveWork(tx, attempt.workKey, {
      ...row,
      participations: [
        ...row.participations.slice(0, -1),
        {
          ...last,
          disposition: acceptedScore === null ? 'unresolved' : 'accepted',
          ...(observation ? { observation } : {}),
        },
      ],
      accepted:
        acceptedScore === null
          ? null
          : { attemptId: attempt.id, score: acceptedScore },
      nextEligibleAtMs: eligibleAt,
    });
  }

  async function settle(input: RankingSettle) {
    const { lease, attemptId, publicationAllowed, ...witness } = input;
    const physical = rankingReceiptSchema.safeParse(input.receipt);
    const structural = rankingSettlementObservationSchema
      .nullable()
      .safeParse(input.observation);
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !physical.success ||
      !structural.success
    ) {
      return invalidBinding;
    }
    const receipt = physical.data;
    const received = structural.data;
    const attributable =
      receipt.delivery === 'responded' &&
      receipt.observedStart &&
      receipt.completion === 'evidenced' &&
      receipt.envelope === 'attributable' &&
      receipt.receiptDigest !== undefined;
    const reason = received?.result?.reason ?? received?.reason;
    const observedReason = reason === undefined ? {} : { reason };
    const observation =
      attributable && received?.attributable
        ? {
            expectedId: received.expectedId,
            attributable: true,
            rawScore: received.rawScore,
            disposition: received.disposition,
            ...observedReason,
          }
        : undefined;
    const publicationOpen = () =>
      controls.now() < workDeadline(lease) && !controls.signal.aborted;
    const result = await operations.mutate(
      'settle-ranking-v1',
      input.operationId,
      { lease, attemptId, ...witness },
      rankingProofSchema,
      async (tx) => {
        const owner = await own(tx, lease, utcNow());
        const { attempt, row } = await owned(tx, owner, attemptId, input);
        if (attempt.state !== 'authorized') {
          refuse('stale_attempt');
        }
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
          attributable &&
          receipt.disposition === 'completed' &&
          receipt.terminal === 'verified' &&
          receipt.metering.kind === 'reliable' &&
          metered.trusted &&
          !metered.quota.closed &&
          controls.now() < (attempt.authorizationUntilMs ?? 0) &&
          beforeProtectedCutoff(
            utc,
            owner.active?.commandUtcDeadline ?? null,
          ) &&
          (publicationAllowed?.() ?? true);
        const acceptedScore = publish
          ? (received?.result?.score ?? null)
          : null;
        const retryable =
          !metered.quota.closed &&
          received?.disposition !== 'invalid_response' &&
          (receipt.status === 429
            ? cooldown !== undefined
            : retryScope(receipt) !== null);
        const eligibleAt =
          retryable && row.participations.length < 4
            ? Math.max(utc + retryMs, cooldown ?? 0)
            : null;
        storeSettlement(
          tx,
          row,
          attempt,
          receipt,
          {
            ...metered.settlement,
            unrepresentable: [...metered.settlement.unrepresentable],
          },
          observation,
          acceptedScore,
          eligibleAt,
        );
        tx.put(commandRef(lease.logicalCommandId), metered.command);
        tx.put(quotaRef(attempt.scopeId), metered.quota);
        tx.put(ownerRef, { ...owner, lastUtc: utc, claimed: null });
        return proof('settled', { attemptId });
      },
      {
        deadline: finalDeadline(lease),
        witnessBytes: witnessBytesV3,
        finalization:
          !publicationOpen() ||
          operations.useProtectedGroupSettlement(lease) === true,
      },
    );
    if (result.kind === 'confirmed') {
      operations.noteGroupClaim(lease, false);
    }
    return result;
  }

  async function abandon(
    tx: ScreeningTransaction,
    owner: Owner,
    id: string,
    utc: number,
    command: Command,
  ) {
    const { attempt, row } = await owned(tx, owner, id);
    if (attempt.state === 'authorized') {
      storeSettlement(
        tx,
        row,
        attempt,
        lostReceipt,
        {
          kind: 'absent',
          exact: {},
          lowerBound: {},
          unrepresentable: [],
          reservation: attempt.charge,
          effectiveDebit: attempt.charge,
          uncertainLiability: attempt.charge,
        },
        undefined,
        null,
        row.participations.length < 4 ? utc + retryMs : null,
      );
      return command;
    }
    if (attempt.state !== 'reserved') {
      refuse('stale_attempt');
    }
    const snapshot = await tx.get(quotaRef(attempt.scopeId));
    let updated = command;
    try {
      const balance = readQuota(snapshot, attempt.scopeId);
      if (trustworthyCredit(balance, attempt.meterFingerprint, utc)) {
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
    } catch {
      // An unavailable ledger cannot establish a credit.
    }
    saveWork(tx, attempt.workKey, {
      ...row,
      participations: row.participations.slice(0, -1),
      nextEligibleAtMs: utc + retryMs,
    });
    saveAttempt(tx, { ...attempt, state: 'abandoned' });
    return updated;
  }

  return { register, readCase, reserve, authorize, confirm, settle, abandon };
}

export type RankingOperations = ReturnType<typeof createRankingOperations>;
