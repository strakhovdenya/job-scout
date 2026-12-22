import {
  emptyScreeningCharge,
  rankingDecisionsMeterBindingSchema,
  rankingDecisionsAllowanceSchema,
  rankingDecisionsVersion,
  screeningAllowanceSchema,
  screeningBoundSchema,
  screeningLimits,
  screeningQuotaIdSchema,
} from '@job-scout/core';
import { preservesLocalAuthorization } from './allowance.ts';
import type { ScreeningRepository } from './contracts.ts';
import {
  acquisitionSchema,
  commandSchema,
  emptySchema,
  quotaSchema,
} from './documents.ts';
import type { createSettlementOperations } from './repository-settlement.ts';
import {
  confirmedVoid,
  finalDeadline,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';
import { holdStorage, initialStorageBudget } from './storage-budget.ts';
import { documentValue, refuse } from './transactions.ts';

const ownershipMs = screeningLimits.ownershipMs;
const commandMs = screeningLimits.commandMs;

export function createCommandOperations(
  storage: ScreeningStorage,
  abandon: ReturnType<typeof createSettlementOperations>['abandon'],
) {
  const {
    allocation,
    controls,
    operations,
    utcNow,
    getCommand,
    documents,
    fence,
    storeIdentity,
  } = storage;
  const { ownerRef, commandRef, quotaRef } = documents;
  const { readOwner, own, currentOwner } = fence;
  const { snapshot, datasetId, continuity } = storeIdentity;

  async function acquire(input: Parameters<ScreeningRepository['acquire']>[0]) {
    const { operationId, logicalCommandId, ownerToken, commandLimit } = input;
    if (
      !screeningQuotaIdSchema.safeParse(logicalCommandId).success ||
      !screeningQuotaIdSchema.safeParse(ownerToken).success ||
      !screeningBoundSchema.safeParse(commandLimit).success ||
      commandLimit.requests < 1
    ) {
      return { kind: 'refused', reason: 'invalid_command' } as const;
    }
    const at = controls.now();
    const result = await operations.mutate(
      'acquire',
      operationId,
      { ...input, allocation },
      acquisitionSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await readOwner(tx);
        if (
          owner &&
          (owner.lastUtc > utc ||
            (owner.active && owner.active.utcExpiry > utc))
        ) {
          refuse('ownership_unavailable');
        }
        const ref = commandRef(logicalCommandId);
        const previous = documentValue(await tx.get(ref), commandSchema);
        const command = previous ?? {
          deadline: utc + commandMs,
          lastClosedAt: null,
          limit: commandLimit,
          debit: emptyScreeningCharge,
          storage: initialStorageBudget,
        };
        if (!same(command.limit, commandLimit) || command.deadline <= utc) {
          refuse('command_unavailable');
        }
        // The entire grant is held by this fence. Reacquisition can reuse only
        // the unused balance returned by a confirmed close.
        const storage =
          command.storage && holdStorage(command.storage, 20, 16, false);
        if (!storage) {
          refuse('storage_limit');
        }
        if (owner?.active) {
          const previousCommand = await getCommand(
            tx,
            owner.active.logicalCommandId,
          );
          const replaced = await abandon(tx, owner, utc, previousCommand);
          tx.put(commandRef(owner.active.logicalCommandId), {
            ...replaced,
            lastClosedAt: Math.min(replaced.deadline, owner.active.utcExpiry),
          });
        }
        const generation = (owner?.generation ?? 0) + 1;
        const lease = {
          token: ownerToken,
          generation,
          logicalCommandId,
          expiresAtMs: at + ownershipMs,
          commandDeadlineMs: at + command.deadline - utc,
        };
        tx.put(ref, { ...command, storage: null, lastClosedAt: null });
        tx.put(ownerRef, {
          generation,
          lastUtc: utc,
          active: {
            ...lease,
            utcExpiry: utc + ownershipMs,
            commandUtcDeadline: command.deadline,
          },
          claimed: null,
        });
        return { lease, storage };
      },
      {
        replay: async (tx, { lease }) => {
          currentOwner(await readOwner(tx), lease, utcNow());
        },
      },
    );
    if (result.kind !== 'confirmed') {
      return result;
    }
    const { lease, storage } = result.value;
    operations.activate(
      lease,
      storage,
      workDeadline(lease),
      finalDeadline(lease),
    );
    return { kind: 'confirmed', value: lease } as const;
  }

  async function close(input: Parameters<ScreeningRepository['close']>[0]) {
    const { lease } = input;
    const closing = operations.closeBudget(lease);
    if (!closing) {
      return { kind: 'refused', reason: 'storage_or_time_limit' } as const;
    }
    const result = await operations.mutate(
      'close',
      input.operationId,
      input,
      emptySchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const command = await getCommand(tx, lease.logicalCommandId);
        const updated = await abandon(tx, owner, utc, command);
        tx.put(commandRef(lease.logicalCommandId), {
          ...updated,
          lastClosedAt: utc,
          storage: closing.unused,
        });
        tx.put(ownerRef, {
          ...owner,
          lastUtc: utc,
          active: null,
          claimed: null,
        });
        return null;
      },
      { deadline: finalDeadline(lease), finalization: closing.finalization },
    );
    if (result.kind === 'confirmed') {
      operations.finishClose();
    }
    return confirmedVoid(result);
  }

  async function recoverAllowance(
    input: Parameters<ScreeningRepository['recoverAllowance']>[0],
  ) {
    const decisions = input.schemaVersion === rankingDecisionsVersion;
    const parsed = (
      decisions ? rankingDecisionsAllowanceSchema : screeningAllowanceSchema
    ).safeParse(input.allowance);
    const binding = rankingDecisionsMeterBindingSchema.safeParse(
      input.meterBinding,
    );
    if (
      decisions !== binding.success ||
      (!decisions &&
        (input.meterBinding !== undefined || input.schemaVersion !== undefined))
    ) {
      return { kind: 'refused', reason: 'unverified_allowance' } as const;
    }
    if (!parsed.success || !(await operations.verify(input.verify))) {
      return { kind: 'refused', reason: 'unverified_allowance' } as const;
    }
    const allowance = parsed.data;
    const result = await operations.mutate(
      'recover',
      input.operationId,
      binding.success ? { allowance, meterBinding: binding.data } : allowance,
      emptySchema,
      async (tx) => {
        const utc = utcNow();
        const ref = quotaRef(allowance.scopeId);
        const value = quotaSchema.safeParse((await tx.get(ref)).data());
        const owner = await readOwner(tx);
        if (
          owner?.claimed ||
          (value.success &&
            (value.data.datasetId !== datasetId ||
              !same(value.data.meterBinding ?? null, binding.data ?? null) ||
              value.data.lastUtc > utc ||
              value.data.allowance.generation === allowance.generation ||
              !preservesLocalAuthorization(value.data.allowance, allowance) ||
              Math.max(utc, allowance.nextEligibleAtMs) <
                value.data.allowance.nextEligibleAtMs)) ||
          allowance.meters.some(
            ({ startsAtMs, endsAtMs }) => utc < startsAtMs || utc >= endsAtMs,
          )
        ) {
          refuse('quota_recovery_refused');
        }
        tx.put(ref, {
          allowance,
          datasetId,
          storeIdentity: snapshot,
          recovery: continuity,
          lastUtc: utc,
          closed: false,
          ...(binding.success ? { meterBinding: binding.data } : {}),
        });
        return null;
      },
    );
    return confirmedVoid(result);
  }

  async function readAllowance(scopeId: string) {
    try {
      const record = documentValue(
        await operations.read(quotaRef(scopeId)),
        quotaSchema,
      );
      if (
        record?.datasetId === datasetId &&
        record.storeIdentity === snapshot &&
        (continuity === 'current' || record.recovery === continuity)
      ) {
        return record.allowance;
      }
    } catch {
      // Missing or unreadable allowance has no spendable headroom.
    }
    return null;
  }

  return { acquire, close, recoverAllowance, readAllowance };
}
