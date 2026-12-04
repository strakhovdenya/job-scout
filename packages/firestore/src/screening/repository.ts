import {
  addScreeningCharge,
  emptyScreeningCharge,
  fitsScreeningCharge,
  hashIngestionJson,
  ingestionUuidSchema,
  screeningAllowanceSchema,
  screeningAttemptSchema as attemptSchema,
  screeningBoundSchema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningSettlementSchema as settlementSchema,
  screeningWorkIdentitySchema as identitySchema,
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
  type Owner,
  type Quota,
  type StoredAttempt,
  type Work,
} from './documents.ts';
import {
  documentValue,
  refuse,
  screeningTransactions,
  type ScreeningTransaction,
} from './transactions.ts';
import { holdStorage, initialStorageBudget } from './storage-budget.ts';
import { reconcileScreeningSettlement } from './settlement.ts';
import type { DocumentSnapshot } from '@google-cloud/firestore';
import type {
  ScreeningAttempt,
  ScreeningAttemptIdentityV3,
  ScreeningAttemptV3,
  ScreeningAuthorizeV3,
  ScreeningClaimV3,
  ScreeningLease,
  ScreeningMutation,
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
  }: Pick<ScreeningWorkIdentity, 'campaignId' | 'caseId'>) =>
    hashIngestionJson([namespace, campaignId, caseId]);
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

  async function abandon(tx: ScreeningTransaction, owner: Owner, utc: number) {
    const claim = owner.claimed;
    const active = owner.active;
    if (!claim || !active) {
      return;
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
      return;
    }
    if (prior.state !== 'reserved') {
      refuse('invalid_storage');
    }
    const command = await getCommand(tx, active.logicalCommandId);
    const storedBalance = await tx.get(quotaRef(prior.scopeId));
    let balance: Quota | undefined;
    try {
      balance = readQuota(storedBalance, prior.scopeId);
    } catch {
      // Fencing can proceed without a credit when the old ledger is unusable.
    }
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
      tx.put(commandRef(active.logicalCommandId), {
        ...command,
        debit: commandChargeAfter(
          command.debit,
          prior.charge,
          emptyScreeningCharge,
          true,
        ),
      });
    }
    saveWork(tx, { ...row, attempts: row.attempts.slice(0, -1) });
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
        let replaced;
        if (owner?.active) {
          replaced = await getCommand(tx, owner.active.logicalCommandId);
          await abandon(tx, owner, utc);
        }
        if (owner?.active && replaced) {
          tx.merge(commandRef(owner.active.logicalCommandId), {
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
        await getCommand(tx, lease.logicalCommandId);
        await abandon(tx, owner, utc);
        // Abandonment can change the debit, so the closure is a merge.
        tx.merge(commandRef(lease.logicalCommandId), {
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
      throw new Error('V3-B: exact participant registration is missing');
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
        const campaign = db
          .collection('screeningEvaluations')
          .doc(hashIngestionJson([namespace, identity.campaignId]));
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
      throw new Error('V3-B: atomic group admission and reserve are missing');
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
        const debit = addScreeningCharge(command.debit, charge);
        if (
          utc >= command.deadline - finalizationMs ||
          !fitsScreeningCharge(debit, command.limit)
        ) {
          refuse('command_allowance');
        }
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
      throw new Error('V3-B: exact group dispatch authorization is missing');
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
        const end = windowCutoff(balance, utc);
        if (
          utc >= command.deadline - finalizationMs ||
          utc < balance.allowance.nextEligibleAtMs ||
          meterFingerprint(balance) !== attempt.meterFingerprint
        ) {
          refuse('quota_unavailable');
        }
        const authorizationUntilMs = Math.min(
          workDeadline(lease),
          controls.now() + end - utc,
          controls.now() + command.deadline - finalizationMs - utc,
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
      throw new Error('V3-B: group dispatch authority confirmation is missing');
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
        owner.active !== null &&
        owner.active.commandUtcDeadline !== null &&
        utc < owner.active.commandUtcDeadline - finalizationMs &&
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
      throw new Error(
        'V3-B: atomic physical and participant settlement is missing',
      );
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
          actualCharge,
          mayCredit,
        } = reconcileScreeningSettlement(
          row,
          attempt,
          settlement,
          balance,
          utc,
          mayPublish,
        );
        tx.put(quotaRef(attempt.scopeId), adjusted);
        tx.put(commandRef(lease.logicalCommandId), {
          ...command,
          debit: commandChargeAfter(
            command.debit,
            attempt.charge,
            actualCharge,
            mayCredit,
          ),
        });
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
      throw new Error(
        'V3-B: exact v3 case and generating provenance readback is missing',
      );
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
    readAttempt(
      _identity: ScreeningAttemptIdentityV3,
    ): Promise<ScreeningAttemptV3 | null> {
      throw new Error('V3-B: exact physical attempt readback is missing');
    },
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
