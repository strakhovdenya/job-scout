import {
  rankingDecisionsVersion,
  screeningAttemptSchema as attemptSchema,
  hashIngestionJson,
  screeningBoundSchema,
  screeningQuotaIdSchema,
} from '@job-scout/core';
import { parseStored } from '../ingestion/documents.ts';
import { meterFingerprint, reserveQuota } from './allowance.ts';
import type { DecisionsReserve, RankingReserve } from './contracts.ts';
import type { RankingProof } from '@job-scout/core';
import type { RankingOperations } from './ranking-repository.ts';
import type { DecisionsProof } from './ranking-decisions-records.ts';
import type {
  ScreeningAttempt,
  ScreeningClaimV3,
  ScreeningMutation,
  ScreeningProofV3,
  ScreeningRepository,
  ScreeningTarget,
} from './contracts.ts';
import {
  attemptDocumentV3Schema,
  bytesOf,
  groupV3Schema,
  participationBytesV3,
  proofV3Schema,
  requestOf,
  resultBytesV3,
  storedWorkV3Schema,
  workBytesV3,
  type StoredAttemptV3,
  type StoredWorkV3,
} from './documents-v3.ts';
import { decoder, type Command, type StoredAttempt } from './documents.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

import { groupEligibility, nextCommandMs } from './repository-eligibility.ts';
import {
  attemptDocument,
  publicAttempt,
  type ScreeningRecords,
} from './repository-records.ts';
import {
  confirmedGroup,
  groupOptions,
  reserveCommandDebit,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';
const reservationSchema = decoder((value) =>
  value === null ? null : parseStored(attemptSchema, value),
);

export function createReservationOperations(
  storage: ScreeningStorage,
  records: ScreeningRecords,
  config: Pick<ScreeningTarget['config'], 'providerMode'>,
  ranking: RankingOperations,
) {
  const {
    namespace,
    operations,
    utcNow,
    getCommand,
    documents,
    fence,
    ledger,
  } = storage;
  const { ownerRef, commandRef, workKey, workRef, attemptRef, quotaRef } =
    documents;
  const { own } = fence;
  const { quota } = ledger;
  const {
    matchesParticipation,
    exactWork,
    saveWork,
    saveWorkV3,
    saveAttemptV3,
  } = records;

  function claimAndReserve(
    input: DecisionsReserve,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  function claimAndReserve(
    input: RankingReserve,
  ): Promise<ScreeningMutation<RankingProof>>;
  function claimAndReserve(
    input: ScreeningClaimV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function claimAndReserve(
    input: Parameters<ScreeningRepository['claimAndReserve']>[0],
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  async function claimAndReserve(
    input:
      | Parameters<ScreeningRepository['claimAndReserve']>[0]
      | ScreeningClaimV3
      | RankingReserve
      | DecisionsReserve,
  ): Promise<
    ScreeningMutation<
      ScreeningAttempt | ScreeningProofV3 | RankingProof | DecisionsProof
    >
  > {
    if (
      input.schemaVersion === 'ranking-v1' ||
      input.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.reserve(input);
    }
    if (input.schemaVersion === 3) {
      return reserveGroup(input);
    }
    const { lease, identity, scopeId, ledgerGeneration, charge } = input;
    if (
      !screeningBoundSchema.safeParse(charge).success ||
      charge.requests !== 1
    ) {
      return { kind: 'refused', reason: 'invalid_charge' } as const;
    }
    const result = await operations.mutate(
      'claim',
      input.operationId,
      input,
      reservationSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const row = await exactWork(tx, identity);
        if (owner.claimed || row.accepted || row.attempts.length >= 4) {
          refuse('work_unavailable');
        }
        const last = row.attempts.at(-1);
        if (last) {
          const status = last.settlement?.kind;
          if (status !== 'retryable' && status !== 'rate_limited') {
            refuse('work_terminal');
          }
          if (row.nextEligibleAtMs === null || utc < row.nextEligibleAtMs) {
            refuse('retry_deferred');
          }
          if (last.logicalCommandId === lease.logicalCommandId) {
            const used = row.attempts.filter(
              ({ logicalCommandId }) =>
                logicalCommandId === lease.logicalCommandId,
            ).length;
            if (used >= 2 || status === 'rate_limited') {
              refuse('retry_deferred');
            }
          } else {
            const previous = await getCommand(tx, last.logicalCommandId);
            const closed = previous.lastClosedAt ?? previous.deadline;
            if (utc < closed + nextCommandMs) {
              refuse('retry_deferred');
            }
          }
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        const debit = reserveCommandDebit(command, charge, utc);
        const balance = await quota(tx, scopeId);
        if (
          balance.allowance.generation !== ledgerGeneration ||
          balance.allowance.meters.some(
            ({ localAuthorizationId }) => localAuthorizationId !== undefined,
          ) ||
          (config.providerMode === 'live_integration' && !input.meterPolicy)
        ) {
          refuse('quota_unavailable');
        }
        const reserved = reserveQuota(balance, charge, utc, input.meterPolicy);
        if (!reserved) {
          if (!row.quotaDeferred) {
            saveWork(tx, { ...row, quotaDeferred: true });
          }
          return null;
        }
        const key = workKey(identity);
        const attempt: StoredAttempt = {
          id: hashIngestionJson([key, lease.generation, input.operationId]),
          ordinal: row.attempts.length + 1,
          logicalCommandId: lease.logicalCommandId,
          ownerGeneration: lease.generation,
          state: 'reserved',
          scopeId,
          ledgerGeneration,
          charge,
          updatedAt: utc,
          meterFingerprint: meterFingerprint(balance),
        };
        tx.put(commandRef(lease.logicalCommandId), { ...command, debit });
        tx.put(quotaRef(scopeId), reserved);
        tx.put(ownerRef, {
          ...owner,
          lastUtc: utc,
          claimed: { workKey: key, scopeId, attemptId: attempt.id },
        });
        tx.put(attemptRef(attempt.id), attemptDocument(row, attempt));
        const { quotaDeferred: _, ...available } = row;
        saveWork(tx, { ...available, attempts: [...row.attempts, attempt] });
        return publicAttempt(attempt);
      },
      { deadline: workDeadline(lease) },
    );
    if (result.kind === 'confirmed') {
      return result.value
        ? ({ kind: 'confirmed', value: result.value } as const)
        : ({ kind: 'refused', reason: 'quota_exhausted' } as const);
    }
    return result;
  }

  function fitsRemainingWork(row: StoredWorkV3) {
    const { participations, ...fixed } = row;
    const remaining = 4 - participations.length;
    return (
      bytesOf(fixed) +
        resultBytesV3 +
        participations.reduce((bytes, entry) => bytes + bytesOf(entry), 0) +
        remaining * participationBytesV3 +
        32 <=
      workBytesV3
    );
  }

  async function readyGroupRows(
    tx: ScreeningTransaction,
    input: ScreeningClaimV3,
    utc: number,
  ) {
    const rows: StoredWorkV3[] = [];
    const previousCommands = new Map<string, Command>();
    let previousAttempt: StoredAttemptV3 | null = null;
    async function priorAttempt(id: string) {
      if (previousAttempt?.id !== id) {
        previousAttempt = documentValue(
          await tx.get(attemptRef(id)),
          attemptDocumentV3Schema,
        );
      }
      return previousAttempt;
    }
    async function priorCommand(id: string) {
      let command = previousCommands.get(id);
      if (!command) {
        command = await getCommand(tx, id);
        previousCommands.set(id, command);
      }
      return command;
    }
    for (const { identity } of input.group.members) {
      const row = documentValue(
        await tx.get(workRef(workKey(identity))),
        storedWorkV3Schema,
      );
      if (
        !row ||
        !same(row.identity, identity) ||
        row.accepted ||
        row.participations.length >= 4
      ) {
        refuse('work_unavailable');
      }
      if (!fitsRemainingWork(row)) {
        refuse('storage_limit');
      }
      const eligibleAt = await groupEligibility(
        row,
        input.lease.logicalCommandId,
        matchesParticipation,
        priorCommand,
        priorAttempt,
      );
      if (eligibleAt === null || utc < eligibleAt) {
        refuse('retry_deferred');
      }
      rows.push(row);
    }
    return rows;
  }

  async function reserveGroup(input: ScreeningClaimV3) {
    const { group, lease, scopeId, ledgerGeneration, charge } = input;
    if (
      !groupV3Schema.safeParse(group).success ||
      !screeningBoundSchema.safeParse(charge).success ||
      charge.requests !== 1 ||
      !screeningQuotaIdSchema.safeParse(scopeId).success ||
      !screeningQuotaIdSchema.safeParse(ledgerGeneration).success ||
      !operations.canFinalizeGroup(lease)
    ) {
      return { kind: 'refused', reason: 'invalid_group_or_storage' } as const;
    }
    const result = await operations.mutate(
      'reserve-v3',
      input.operationId,
      input,
      proofV3Schema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        if (owner.claimed || !operations.canFinalizeGroup(lease)) {
          refuse('work_unavailable');
        }
        const rows = await readyGroupRows(tx, input, utc);
        const command = await getCommand(tx, lease.logicalCommandId);
        const debit = reserveCommandDebit(command, charge, utc);
        const balance = await quota(tx, scopeId);
        const live = config.providerMode === 'live_integration';
        if (
          balance.allowance.generation !== ledgerGeneration ||
          (live && !input.meterPolicy) ||
          (!live &&
            balance.allowance.meters.some(
              ({ localAuthorizationId }) => localAuthorizationId !== undefined,
            ))
        ) {
          refuse('quota_unavailable');
        }
        const reserved = reserveQuota(balance, charge, utc, input.meterPolicy);
        if (!reserved) {
          for (const row of rows) {
            if (!row.quotaDeferred) {
              saveWorkV3(tx, { ...row, quotaDeferred: true });
            }
          }
          return null;
        }
        const id = hashIngestionJson([
          namespace,
          'group-v3',
          lease.generation,
          input.operationId,
          group,
        ]);
        const members = rows.map((row, position) => {
          const member = group.members[position];
          if (!member) {
            refuse('invalid_group');
          }
          return {
            workKey: workKey(row.identity),
            identityDigest: hashIngestionJson(row.identity),
            position: member.position,
            localId:
              member.localId === 'p1' ? ('p1' as const) : ('p2' as const),
            ordinal: row.participations.length + 1,
          };
        });
        saveAttemptV3(tx, {
          schemaVersion: 3,
          id,
          request: requestOf(group),
          members,
          logicalCommandId: lease.logicalCommandId,
          state: 'reserved',
          ownerGeneration: owner.generation,
          scopeId,
          ledgerGeneration,
          charge,
          meterFingerprint: meterFingerprint(balance),
        });
        tx.put(commandRef(lease.logicalCommandId), { ...command, debit });
        tx.put(quotaRef(scopeId), reserved);
        tx.put(ownerRef, {
          ...owner,
          lastUtc: utc,
          claimed: { schemaVersion: 3, scopeId, attemptId: id },
        });
        for (const [position, row] of rows.entries()) {
          const member = members[position];
          if (!member) {
            refuse('invalid_group');
          }
          const { quotaDeferred: _quotaDeferred, ...available } = row;
          const {
            workKey: _workKey,
            identityDigest: _identityDigest,
            ...pointer
          } = member;
          saveWorkV3(tx, {
            ...available,
            participations: [
              ...row.participations,
              {
                ...pointer,
                attemptId: id,
                logicalCommandId: lease.logicalCommandId,
              },
            ],
          });
        }
        return {
          transition: 'reserved',
          attemptId: id,
        } satisfies ScreeningProofV3;
      },
      groupOptions(lease),
    );
    if (
      result.kind === 'uncertain' ||
      (result.kind === 'confirmed' && result.value)
    ) {
      operations.noteGroupClaim(lease, true);
    }
    return confirmedGroup(result);
  }

  return { claimAndReserve };
}
