import {
  addScreeningCharge,
  emptyScreeningCharge,
  fitsScreeningCharge,
  hashIngestionJson,
  ingestionUuidSchema,
  screeningAllowanceSchema,
  screeningAttemptSchema as attemptSchema,
  screeningBoundSchema,
  screeningObservationV3Schema,
  screeningPhysicalReceiptV3Schema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningSettlementSchema as settlementSchema,
  screeningWorkIdentitySchema as identitySchema,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import { parseStored } from '../ingestion/documents.ts';
import { createFirestore } from '../client.ts';
import { assertLocalEmulatorTarget } from '../emulator.ts';
import {
  commandChargeAfter,
  meterFingerprint,
  reconcileQuota,
  reserveQuota,
  trustworthyCredit,
  windowCutoff,
} from './allowance.ts';
import {
  acquisitionSchema,
  attemptDocumentSchema,
  campaignSchema,
  commandSchema,
  decoder,
  emptySchema,
  ownerSchema,
  quotaSchema,
  workSchema,
  type Command,
  type Owner,
  type Quota,
  type StoredAttempt,
  type Work,
} from './documents.ts';
import {
  attemptDocumentV3Schema,
  bytesOf,
  groupV3Schema,
  participationBytesV3,
  proofV3Schema,
  publicWorkV3,
  requestOf,
  resultBytesV3,
  storedWorkV3Schema,
  storeObservationV3,
  witnessBytesV3,
  workBytesV3,
  workIdentityV3Schema,
  type StoredAttemptV3,
  type StoredWorkV3,
} from './documents-v3.ts';
import {
  documentValue,
  refuse,
  screeningTransactions,
  type ScreeningTransaction,
} from './transactions.ts';
import { holdStorage, initialStorageBudget } from './storage-budget.ts';
import {
  reconcileScreeningMeter,
  reconcileScreeningSettlement,
} from './settlement.ts';
import type { DocumentSnapshot } from '@google-cloud/firestore';
import type {
  ScreeningAttempt,
  ScreeningAttemptIdentityV3,
  ScreeningAttemptV3,
  ScreeningAuthorizeV3,
  ScreeningClaimV3,
  ScreeningConfirmV3,
  ScreeningLease,
  ScreeningMutation,
  ScreeningMemberDispositionV3,
  ScreeningProofV3,
  ScreeningReadCaseV3,
  ScreeningRegisterV3,
  ScreeningRepository,
  ScreeningRepositoryControls,
  ScreeningSettleV3,
  ScreeningTarget,
  ScreeningWorkIdentity,
  ScreeningWorkRow,
  ScreeningWorkRowV3,
} from './contracts.ts';

export type * from './contracts.ts';

const ownershipMs = 480_000;
const commandMs = 420_000;
const finalizationMs = 5_000;
const retryMs = 1_000;
const nextCommandMs = 60_000;
const beforeProtectedCutoff = (utc: number, deadline: number | null) =>
  deadline !== null && utc < deadline - finalizationMs;

function reserveCommandDebit(
  command: Command,
  charge: Command['debit'],
  utc: number,
) {
  const debit = addScreeningCharge(command.debit, charge);
  if (
    !beforeProtectedCutoff(utc, command.deadline) ||
    command.unrepresentableDebit ||
    !fitsScreeningCharge(debit, command.limit)
  ) {
    refuse('command_allowance');
  }
  return debit;
}

function dispatchWindowEnd(
  balance: Quota,
  command: Command,
  fingerprint: string,
  utc: number,
) {
  const end = windowCutoff(balance, utc);
  if (
    !beforeProtectedCutoff(utc, command.deadline) ||
    command.unrepresentableDebit ||
    utc < balance.allowance.nextEligibleAtMs ||
    meterFingerprint(balance) !== fingerprint
  ) {
    refuse('quota_unavailable');
  }
  return Math.min(end, command.deadline - finalizationMs);
}

function groupRetryScope(receipt: ScreeningPhysicalReceiptV3) {
  if (receipt.status === 429) {
    return 'later';
  }
  if (
    receipt.disposition === 'cleanup_failed' ||
    (receipt.disposition === 'timeout' && receipt.completion === 'evidenced')
  ) {
    return 'later';
  }
  if (
    receipt.completion !== 'evidenced' &&
    (receipt.disposition === 'timeout' ||
      receipt.disposition === 'transport_failure' ||
      [500, 502, 503, 504].includes(receipt.status ?? 0))
  ) {
    return 'command';
  }
  return null;
}
const workDeadline = (lease: ScreeningLease) =>
  Math.min(lease.expiresAtMs, lease.commandDeadlineMs - finalizationMs);
const finalDeadline = (lease: ScreeningLease) =>
  Math.min(lease.expiresAtMs, lease.commandDeadlineMs);
const reservationSchema = decoder((value) =>
  value === null ? null : parseStored(attemptSchema, value),
);

function same(left: unknown, right: unknown) {
  return hashIngestionJson(left) === hashIngestionJson(right);
}

function confirmedVoid(result: ScreeningMutation<null>): ScreeningMutation {
  if (result.kind === 'confirmed') {
    return { kind: 'confirmed', value: undefined };
  }
  return result;
}

function attemptView(
  attempt: StoredAttempt,
  accepted: Work['accepted'],
): ScreeningAttempt {
  const {
    id,
    ordinal,
    logicalCommandId,
    charge,
    state,
    settlement,
    authorizationUntilMs,
  } = attempt;
  const base = {
    id,
    ordinal,
    logicalCommandId,
    charge,
    state,
    ...(authorizationUntilMs === undefined ? {} : { authorizationUntilMs }),
  };
  if (!settlement) {
    return base;
  }
  if (settlement.kind !== 'accepted') {
    return { ...base, settlement: { ...settlement, kind: settlement.kind } };
  }
  if (!accepted) {
    refuse('invalid_storage');
  }
  return {
    ...base,
    settlement: { ...settlement, kind: 'accepted', decision: accepted },
  };
}

function workView(work: Work): ScreeningWorkRow {
  return {
    ...work,
    attempts: work.attempts.map((attempt) =>
      attemptView(attempt, work.accepted),
    ),
  };
}

export function createScreeningRepository(
  target: ScreeningTarget,
  controls: ScreeningRepositoryControls,
): ScreeningRepository {
  const { config, role, datasetId } = target;
  const { baseUrl, projectId } = assertLocalEmulatorTarget(config);
  const validTarget =
    role === 'evaluation'
      ? projectId === 'demo-job-scout-eval' &&
        baseUrl.origin === 'http://127.0.0.1:8082'
      : projectId === 'demo-job-scout-test' &&
        baseUrl.origin === 'http://127.0.0.1:8080';
  const { processId, volumeId, hubUrl, continuity } = target.store;
  const hub = new URL(hubUrl);
  const validMode =
    config.providerMode === 'offline' ||
    (role === 'evaluation' &&
      config.environment === 'local' &&
      config.providerMode === 'live_integration' &&
      config.aiBudget !== null);
  if (
    !validTarget ||
    !validMode ||
    !ingestionUuidSchema.safeParse(datasetId).success ||
    !screeningQuotaIdSchema.safeParse(processId).success ||
    !screeningQuotaIdSchema.safeParse(volumeId).success ||
    hub.protocol !== 'http:' ||
    hub.hostname !== '127.0.0.1' ||
    hub.href !== hub.origin + '/' ||
    !['current', 'reset', 'restored'].includes(continuity)
  ) {
    throw new Error('Invalid screening repository target');
  }
  const snapshot = hashIngestionJson([
    role,
    projectId,
    datasetId,
    processId,
    volumeId,
    hub.origin,
  ]);
  const namespace = hashIngestionJson([
    'screening-v1',
    role,
    projectId,
    datasetId,
  ]);
  const db = createFirestore(config);
  const operations = screeningTransactions(db, namespace, controls);
  const allocation = randomUUID();
  const ownerRef = db.collection('screeningOwners').doc(namespace);
  const commandRef = (id: string) =>
    db.collection('screeningCommands').doc(hashIngestionJson([namespace, id]));
  const workKey = ({
    campaignId,
    caseId,
    schemaVersion,
  }: Pick<ScreeningWorkIdentity, 'campaignId' | 'caseId'> & {
    schemaVersion?: 3;
  }) => {
    const identity = [namespace, campaignId, caseId];
    return hashIngestionJson(
      schemaVersion === 3 ? [...identity, 'v3'] : identity,
    );
  };
  const campaignRef = (campaignId: string) =>
    db
      .collection('screeningEvaluations')
      .doc(hashIngestionJson([namespace, campaignId]));
  const workRef = (key: string) => db.collection('screeningWork').doc(key);
  const attemptRef = (id: string) => db.collection('screeningAttempts').doc(id);
  const quotaRef = (id: string) =>
    db.collection('screeningQuota').doc(hashIngestionJson([role, id]));

  function utcNow() {
    const time = screeningQuotaTimeSchema.safeParse(controls.utcNow());
    if (!time.success) {
      refuse('invalid_clock');
    }
    return time.data;
  }

  function readOwner(tx: ScreeningTransaction) {
    return tx.get(ownerRef).then((value) => documentValue(value, ownerSchema));
  }

  async function own(
    tx: ScreeningTransaction,
    lease: ScreeningLease,
    utc: number,
  ) {
    if (!operations.hasLease(lease)) {
      refuse('stale_ownership');
    }
    return currentOwner(await readOwner(tx), lease, utc);
  }

  function currentOwner(
    owner: Owner | null,
    lease: ScreeningLease,
    utc: number,
  ) {
    const active = owner?.active;
    if (
      !owner ||
      !active ||
      utc < owner.lastUtc ||
      utc >= active.utcExpiry ||
      active.commandUtcDeadline === null ||
      utc >= active.commandUtcDeadline ||
      !same(activeLease(active), lease) ||
      controls.now() >= finalDeadline(lease)
    ) {
      refuse('stale_ownership');
    }
    return owner;
  }

  function activeLease(active: NonNullable<Owner['active']>) {
    const {
      utcExpiry: _storedCutoff,
      commandUtcDeadline: _commandCutoff,
      ...lease
    } = active;
    return lease;
  }

  function readQuota(document: DocumentSnapshot, id: string): Quota {
    const found = documentValue(document, quotaSchema);
    if (
      found?.allowance.scopeId !== id ||
      found.datasetId !== datasetId ||
      found.storeIdentity !== snapshot ||
      (continuity !== 'current' && found.recovery !== continuity)
    ) {
      refuse('quota_unavailable');
    }
    return found;
  }

  async function quota(tx: ScreeningTransaction, id: string): Promise<Quota> {
    return readQuota(await tx.get(quotaRef(id)), id);
  }

  async function exactWork(
    tx: ScreeningTransaction,
    identity: ScreeningWorkIdentity,
  ) {
    const row = documentValue(
      await tx.get(workRef(workKey(identity))),
      workSchema,
    );
    if (!row || !same(row.identity, identity)) {
      refuse('work_identity_mismatch');
    }
    return row;
  }

  function saveWork(tx: ScreeningTransaction, row: Work) {
    const checked = workSchema.safeParse(row);
    if (!checked.success) {
      refuse('invalid_work');
    }
    tx.put(workRef(workKey(row.identity)), row);
  }

  async function getCommand(tx: ScreeningTransaction, id: string) {
    const previous = documentValue(await tx.get(commandRef(id)), commandSchema);
    if (!previous) {
      refuse('missing_command');
    }
    return previous;
  }

  async function currentAttempt(
    tx: ScreeningTransaction,
    owner: Owner,
    row: Work,
    attemptId: string,
  ) {
    const attempt = row.attempts.at(-1);
    if (
      attempt?.id !== attemptId ||
      owner.claimed?.attemptId !== attemptId ||
      owner.claimed.workKey !== workKey(row.identity) ||
      owner.claimed.scopeId !== attempt.scopeId ||
      attempt.ownerGeneration !== owner.generation
    ) {
      refuse('stale_attempt');
    }
    const journal = documentValue(
      await tx.get(attemptRef(attemptId)),
      attemptDocumentSchema,
    );
    if (!journal || !same(journal, attemptDocument(row, attempt))) {
      refuse('invalid_storage');
    }
    return attempt;
  }

  async function abandon(
    tx: ScreeningTransaction,
    owner: Owner,
    utc: number,
    command: Command,
  ) {
    const claim = owner.claimed;
    const active = owner.active;
    if (!claim || !active) {
      return command;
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
    const parsed = screeningAllowanceSchema.safeParse(input.allowance);
    if (!parsed.success || !(await operations.verify(input.verify))) {
      return { kind: 'refused', reason: 'unverified_allowance' } as const;
    }
    const allowance = parsed.data;
    const result = await operations.mutate(
      'recover',
      input.operationId,
      allowance,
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
              value.data.lastUtc > utc ||
              value.data.allowance.generation === allowance.generation ||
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
        });
        return null;
      },
    );
    return confirmedVoid(result);
  }

  function registerWork(
    input: ScreeningRegisterV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function registerWork(
    input: Parameters<ScreeningRepository['registerWork']>[0],
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  async function registerWork(
    input:
      Parameters<ScreeningRepository['registerWork']>[0] | ScreeningRegisterV3,
  ): Promise<ScreeningMutation<ScreeningWorkRow | ScreeningProofV3>> {
    if (input.schemaVersion === 3) {
      return registerGroupMember(input);
    }
    const { identity, lease } = input;
    if (!identitySchema.safeParse(identity).success) {
      return { kind: 'refused', reason: 'invalid_work' } as const;
    }
    const result = await operations.mutate(
      'register',
      input.operationId,
      input,
      workSchema,
      async (tx) => {
        await own(tx, lease, utcNow());
        const campaign = campaignRef(identity.campaignId);
        const existing = documentValue(await tx.get(campaign), campaignSchema);
        const row = documentValue(
          await tx.get(workRef(workKey(identity))),
          workSchema,
        );
        if (
          (existing && existing.digest !== identity.campaignDigest) ||
          (row && !same(row.identity, identity))
        ) {
          refuse('work_identity_mismatch');
        }
        if (!existing) {
          tx.put(campaign, { digest: identity.campaignDigest });
        }
        if (row) {
          return row;
        }
        const initialized: Work = {
          identity,
          attempts: [],
          accepted: null,
          nextEligibleAtMs: null,
        };
        saveWork(tx, initialized);
        return initialized;
      },
      { deadline: workDeadline(lease) },
    );
    if (result.kind === 'confirmed') {
      return { ...result, value: workView(result.value) };
    }
    return result;
  }

  function claimAndReserve(
    input: ScreeningClaimV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function claimAndReserve(
    input: Parameters<ScreeningRepository['claimAndReserve']>[0],
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  async function claimAndReserve(
    input:
      Parameters<ScreeningRepository['claimAndReserve']>[0] | ScreeningClaimV3,
  ): Promise<ScreeningMutation<ScreeningAttempt | ScreeningProofV3>> {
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
        if (balance.allowance.generation !== ledgerGeneration) {
          refuse('quota_unavailable');
        }
        if (config.providerMode === 'live_integration' && !input.meterPolicy) {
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

  function markDispatchAuthorized(
    input: ScreeningAuthorizeV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function markDispatchAuthorized(
    input: Parameters<ScreeningRepository['markDispatchAuthorized']>[0],
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  async function markDispatchAuthorized(
    input:
      | Parameters<ScreeningRepository['markDispatchAuthorized']>[0]
      | ScreeningAuthorizeV3,
  ): Promise<ScreeningMutation<ScreeningAttempt | ScreeningProofV3>> {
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
      return (
        owner.claimed?.workKey === workKey(identity) &&
        owner.claimed.attemptId === attemptId &&
        owner.claimed.scopeId === scopeId &&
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

  function settleAttempt(
    input: ScreeningSettleV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function settleAttempt(
    input: Parameters<ScreeningRepository['settleAttempt']>[0],
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  async function settleAttempt(
    input:
      Parameters<ScreeningRepository['settleAttempt']>[0] | ScreeningSettleV3,
  ): Promise<ScreeningMutation<ScreeningWorkRow | ScreeningProofV3>> {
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

  function readCase(
    identity: ScreeningReadCaseV3,
  ): Promise<ScreeningWorkRowV3 | null>;
  function readCase(
    identity: Parameters<ScreeningRepository['readCase']>[0],
  ): Promise<ScreeningWorkRow | null>;
  async function readCase(
    identity:
      Parameters<ScreeningRepository['readCase']>[0] | ScreeningReadCaseV3,
  ): Promise<ScreeningWorkRow | ScreeningWorkRowV3 | null> {
    if (identity.schemaVersion === 3) {
      return readGroupMember(identity);
    }
    try {
      const row = documentValue(
        await operations.read(workRef(workKey(identity))),
        workSchema,
      );
      if (
        row?.identity.campaignId === identity.campaignId &&
        row.identity.caseId === identity.caseId
      ) {
        return workView(row);
      }
    } catch {
      // Unreadable state does not establish a result.
    }
    return null;
  }

  const groupOptions = (lease: ScreeningLease) => ({
    deadline: workDeadline(lease),
    witnessBytes: witnessBytesV3,
  });

  function saveWorkV3(tx: ScreeningTransaction, row: StoredWorkV3) {
    if (!storedWorkV3Schema.safeParse(row).success) {
      refuse('invalid_work');
    }
    tx.put(workRef(workKey(row.identity)), row);
  }

  function saveAttemptV3(tx: ScreeningTransaction, attempt: StoredAttemptV3) {
    if (!attemptDocumentV3Schema.safeParse(attempt).success) {
      refuse('invalid_attempt');
    }
    tx.put(attemptRef(attempt.id), attempt);
  }

  async function registerGroupMember(input: ScreeningRegisterV3) {
    const { identity, lease } = input;
    if (!workIdentityV3Schema.safeParse(identity).success) {
      return { kind: 'refused', reason: 'invalid_work' } as const;
    }
    const key = workKey(identity);
    const result = await operations.mutate(
      'register-v3',
      input.operationId,
      input,
      proofV3Schema,
      async (tx) => {
        await own(tx, lease, utcNow());
        const campaign = campaignRef(identity.campaignId);
        const existing = documentValue(await tx.get(campaign), campaignSchema);
        const row = await tx.get(workRef(key));
        const registration = workIdentityV3Schema.safeParse(
          row.get('identity'),
        );
        if (
          (existing && existing.digest !== identity.campaignDigest) ||
          (row.exists &&
            (!registration.success || !same(registration.data, identity)))
        ) {
          refuse('work_identity_mismatch');
        }
        if (!existing) {
          tx.put(campaign, { digest: identity.campaignDigest });
        }
        if (!row.exists) {
          saveWorkV3(tx, {
            schemaVersion: 3,
            identity,
            accepted: null,
            participations: [],
            nextEligibleAtMs: null,
          });
        }
        return {
          transition: 'registered',
          workKey: key,
        } satisfies ScreeningProofV3;
      },
      groupOptions(lease),
    );
    return confirmedGroup(result);
  }

  function confirmedGroup(
    result: ScreeningMutation<ScreeningProofV3 | null>,
  ): ScreeningMutation<ScreeningProofV3> {
    if (result.kind === 'confirmed') {
      return result.value
        ? { kind: 'confirmed', value: result.value }
        : { kind: 'refused', reason: 'quota_exhausted' };
    }
    return result;
  }

  async function readGroupRows(
    tx: Pick<ScreeningTransaction, 'get'>,
    attempt: StoredAttemptV3,
  ) {
    const rows: StoredWorkV3[] = [];
    for (const member of attempt.members) {
      const row = documentValue(
        await tx.get(workRef(member.workKey)),
        storedWorkV3Schema,
      );
      if (!row || !matchesParticipation(attempt, row, member.ordinal)) {
        refuse('invalid_storage');
      }
      rows.push(row);
    }
    return rows;
  }

  function matchesParticipation(
    attempt: StoredAttemptV3,
    row: StoredWorkV3,
    ordinal: number,
  ) {
    const pointer = row.participations[ordinal - 1];
    const member = pointer && attempt.members[pointer.position];
    return (
      !!member &&
      pointer.attemptId === attempt.id &&
      pointer.logicalCommandId === attempt.logicalCommandId &&
      member.workKey === workKey(row.identity) &&
      member.identityDigest === hashIngestionJson(row.identity) &&
      member.localId === pointer.localId &&
      member.ordinal === ordinal &&
      (attempt.state === 'settled') === (pointer.disposition !== undefined) &&
      (pointer.disposition !== 'accepted' ||
        (attempt.receipt?.delivery === 'responded' &&
          attempt.receipt.completion === 'evidenced' &&
          attempt.receipt.terminal !== 'unproven' &&
          attempt.receipt.envelope === 'attributable' &&
          attempt.receipt.disposition === 'completed')) &&
      attempt.state !== 'abandoned'
    );
  }

  function matchesGroup(
    attempt: StoredAttemptV3,
    identity: ScreeningAttemptIdentityV3,
    readback = false,
  ) {
    const request = requestOf(identity.group);
    const { descriptorDigest: _descriptorDigest, ...capture } = attempt.request;
    const expected =
      readback && !request.descriptorDigest ? capture : attempt.request;
    return (
      identity.attemptId === attempt.id &&
      same(request, expected) &&
      identity.group.members.length === attempt.members.length &&
      identity.group.members.every((member, index) => {
        const stored = attempt.members[index];
        return (
          stored?.identityDigest === hashIngestionJson(member.identity) &&
          stored.workKey === workKey(member.identity) &&
          stored.localId === member.localId &&
          stored.position === member.position
        );
      })
    );
  }

  async function ownedGroup(
    tx: ScreeningTransaction,
    owner: Owner,
    attemptId: string,
    identity?: ScreeningAttemptIdentityV3,
  ) {
    const attempt = documentValue(
      await tx.get(attemptRef(attemptId)),
      attemptDocumentV3Schema,
    );
    if (
      !attempt ||
      owner.claimed?.schemaVersion !== 3 ||
      owner.claimed.attemptId !== attemptId ||
      attempt.id !== attemptId ||
      owner.claimed.scopeId !== attempt.scopeId ||
      owner.generation !== attempt.ownerGeneration ||
      owner.active?.logicalCommandId !== attempt.logicalCommandId ||
      (identity && !matchesGroup(attempt, identity))
    ) {
      refuse('stale_attempt');
    }
    return attempt;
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

  async function groupEligibility(
    row: StoredWorkV3,
    current: string,
    priorCommand: (id: string) => Promise<Command | null>,
    priorAttempt: (id: string) => Promise<StoredAttemptV3 | null>,
  ) {
    if (
      row.accepted ||
      row.participations.length >= 4 ||
      row.participations.filter(
        ({ logicalCommandId }) => logicalCommandId === current,
      ).length >= 2
    ) {
      return null;
    }
    const last = row.participations.at(-1);
    if (!last) {
      return 0;
    }
    if (!last.disposition || row.nextEligibleAtMs === null) {
      return null;
    }
    const attempt = await priorAttempt(last.attemptId);
    if (
      !attempt?.receipt ||
      !matchesParticipation(attempt, row, last.ordinal)
    ) {
      return null;
    }
    const retry = groupRetryScope(attempt.receipt);
    if (
      retry === null ||
      (attempt.receipt.status === 429 &&
        attempt.receipt.retryAfterMs === undefined)
    ) {
      return null;
    }
    if (last.logicalCommandId === current) {
      return retry === 'command' ? row.nextEligibleAtMs : null;
    }
    const previous = await priorCommand(last.logicalCommandId);
    if (!previous) {
      return null;
    }
    return (
      screeningQuotaTimeSchema.safeParse(
        Math.max(
          row.nextEligibleAtMs,
          (previous.lastClosedAt ?? previous.deadline) + nextCommandMs,
        ),
      ).data ?? null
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
        if (
          balance.allowance.generation !== ledgerGeneration ||
          (config.providerMode === 'live_integration' && !input.meterPolicy)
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
      return (
        owner.claimed?.schemaVersion === 3 &&
        owner.claimed.attemptId === attemptId &&
        owner.claimed.scopeId === scopeId &&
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

  async function readGroupMember(
    identity: ScreeningReadCaseV3,
  ): Promise<ScreeningWorkRowV3 | null> {
    try {
      const row = documentValue(
        await operations.read(workRef(workKey(identity))),
        storedWorkV3Schema,
      );
      if (
        row?.identity.campaignId !== identity.campaignId ||
        row.identity.caseId !== identity.caseId
      ) {
        return null;
      }
      let latest: StoredAttemptV3 | null = null;
      for (const { attemptId, ordinal } of row.participations) {
        const attempt = documentValue(
          await operations.read(attemptRef(attemptId)),
          attemptDocumentV3Schema,
        );
        if (!attempt || !matchesParticipation(attempt, row, ordinal)) {
          return null;
        }
        latest = attempt;
      }
      const view = publicWorkV3(row);
      if (identity.forLogicalCommand === undefined) {
        return view;
      }
      const campaign = documentValue(
        await operations.read(campaignRef(row.identity.campaignId)),
        campaignSchema,
      );
      if (campaign?.digest !== row.identity.campaignDigest) {
        return null;
      }
      const commandEligibleAtMs = await groupEligibility(
        row,
        identity.forLogicalCommand,
        async (id) =>
          documentValue(await operations.read(commandRef(id)), commandSchema),
        (id) => Promise.resolve(latest?.id === id ? latest : null),
      );
      return { ...view, commandEligibleAtMs };
    } catch {
      return null;
    }
  }

  async function readAttempt(
    identity: ScreeningAttemptIdentityV3,
  ): Promise<ScreeningAttemptV3 | null> {
    if (
      !groupV3Schema.safeParse(identity.group).success ||
      !screeningRequestDigestSchema.safeParse(identity.attemptId).success
    ) {
      return null;
    }
    try {
      const tx = { get: operations.read };
      const attempt = documentValue(
        await tx.get(attemptRef(identity.attemptId)),
        attemptDocumentV3Schema,
      );
      if (!attempt || !matchesGroup(attempt, identity, true)) {
        return null;
      }
      if (attempt.state !== 'abandoned') {
        await readGroupRows(tx, attempt);
      }
      const state = attempt.state;
      return {
        identity: {
          ...identity,
          group: { ...identity.group, ...attempt.request },
        },
        state,
        logicalCommandId: attempt.logicalCommandId,
        charge: attempt.charge,
        ...(attempt.receipt ? { receipt: attempt.receipt } : {}),
        ...(attempt.metering ? { metering: attempt.metering } : {}),
      };
    } catch {
      return null;
    }
  }

  return {
    acquire,
    close,
    recoverAllowance,
    async readAllowance(scopeId) {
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
    },
    registerWork,
    readCase,
    readAttempt,
    claimAndReserve,
    markDispatchAuthorized,
    confirmDispatch,
    settleAttempt,
    dispose: async () => {
      await operations.dispose();
    },
  };
}

function attemptDocument(row: Work, entry: StoredAttempt) {
  return { workIdentity: hashIngestionJson(row.identity), entry };
}

function publicAttempt({
  id,
  ordinal,
  logicalCommandId,
  state,
  charge,
  authorizationUntilMs,
}: StoredAttempt) {
  return {
    id,
    ordinal,
    logicalCommandId,
    state,
    charge,
    ...(authorizationUntilMs === undefined ? {} : { authorizationUntilMs }),
  };
}
import { randomUUID } from 'node:crypto';
