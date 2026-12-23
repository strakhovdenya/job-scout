import { randomUUID } from 'node:crypto';
import type { DocumentSnapshot } from '@google-cloud/firestore';
import {
  addScreeningCharge,
  fitsScreeningCharge,
  hashIngestionJson,
  screeningQuotaTimeSchema,
} from '@job-scout/core';
import { createFirestore } from '../client.ts';
import type {
  ScreeningLease,
  ScreeningMutation,
  ScreeningProofV3,
  ScreeningRepositoryControls,
  ScreeningTarget,
  ScreeningWorkIdentity,
} from './contracts.ts';
import { meterFingerprint, windowCutoff } from './allowance.ts';
import { witnessBytesV3 } from './documents-v3.ts';
import {
  commandSchema,
  ownerSchema,
  quotaSchema,
  type Command,
  type Owner,
  type Quota,
} from './documents.ts';
import {
  documentValue,
  refuse,
  screeningTransactions,
  type ScreeningTransaction,
} from './transactions.ts';

export const finalizationMs = 5_000;
export const retryMs = 1_000;
export const beforeProtectedCutoff = (utc: number, deadline: number | null) =>
  deadline !== null && utc < deadline - finalizationMs;
export const workDeadline = (lease: ScreeningLease) =>
  Math.min(lease.expiresAtMs, lease.commandDeadlineMs - finalizationMs);
export const finalDeadline = (lease: ScreeningLease) =>
  Math.min(lease.expiresAtMs, lease.commandDeadlineMs);

export function same(left: unknown, right: unknown) {
  return hashIngestionJson(left) === hashIngestionJson(right);
}

export function confirmedVoid(
  result: ScreeningMutation<null>,
): ScreeningMutation {
  if (result.kind === 'confirmed') {
    return { kind: 'confirmed', value: undefined };
  }
  return result;
}

export const groupOptions = (lease: ScreeningLease) => ({
  deadline: workDeadline(lease),
  witnessBytes: witnessBytesV3,
});

export function confirmedGroup(
  result: ScreeningMutation<ScreeningProofV3 | null>,
): ScreeningMutation<ScreeningProofV3> {
  if (result.kind === 'confirmed') {
    return result.value
      ? { kind: 'confirmed', value: result.value }
      : { kind: 'refused', reason: 'quota_exhausted' };
  }
  return result;
}

export function createScreeningStorage(
  target: ScreeningTarget,
  controls: ScreeningRepositoryControls,
  namespace: string,
  snapshot: string,
  db = createFirestore(target.config),
) {
  const { role, datasetId } = target;
  const { continuity } = target.store;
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

  let cachedOwner: { key: string; owner: Owner } | null = null;
  function ownerCacheKey(lease: ScreeningLease) {
    return lease.token + ':' + String(lease.generation);
  }
  function invalidateOwner() {
    cachedOwner = null;
  }
  function readOwner(tx: ScreeningTransaction) {
    return tx.get(ownerRef).then((value) => {
      const parsed = documentValue(value, ownerSchema);
      cachedOwner = null;
      return parsed;
    });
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

  async function ownCached(
    tx: ScreeningTransaction,
    lease: ScreeningLease,
    utc: number,
  ) {
    if (!operations.hasLease(lease)) {
      refuse('stale_ownership');
    }
    const key = ownerCacheKey(lease);
    if (cachedOwner?.key === key) {
      return currentOwner(cachedOwner.owner, lease, utc);
    }
    const owner = currentOwner(await readOwner(tx), lease, utc);
    cachedOwner = { key, owner };
    return owner;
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

  function readQuota(
    document: DocumentSnapshot,
    id: string,
    meterBinding?: Quota['meterBinding'],
  ): Quota {
    const found = documentValue(document, quotaSchema);
    if (
      found?.allowance.scopeId !== id ||
      found.datasetId !== datasetId ||
      found.storeIdentity !== snapshot ||
      !same(found.meterBinding ?? null, meterBinding ?? null) ||
      (continuity !== 'current' && found.recovery !== continuity)
    ) {
      refuse('quota_unavailable');
    }
    return found;
  }

  async function quota(
    tx: ScreeningTransaction,
    id: string,
    meterBinding?: Quota['meterBinding'],
  ): Promise<Quota> {
    return readQuota(await tx.get(quotaRef(id)), id, meterBinding);
  }

  async function getCommand(tx: ScreeningTransaction, id: string) {
    const previous = documentValue(await tx.get(commandRef(id)), commandSchema);
    if (!previous) {
      refuse('missing_command');
    }
    return previous;
  }

  return {
    allocation,
    namespace,
    controls,
    operations,
    utcNow,
    getCommand,
    documents: {
      ownerRef,
      commandRef,
      workKey,
      campaignRef,
      workRef,
      attemptRef,
      quotaRef,
    },
    fence: { readOwner, own, ownCached, invalidateOwner, currentOwner },
    ledger: { readQuota, quota },
    storeIdentity: {
      datasetId,
      snapshot,
      continuity,
      role,
      committedJobicyStatus: target.committedJobicyStatus,
    },
  };
}

export type ScreeningStorage = ReturnType<typeof createScreeningStorage>;

export function reserveCommandDebit(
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

export function dispatchWindowEnd(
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
