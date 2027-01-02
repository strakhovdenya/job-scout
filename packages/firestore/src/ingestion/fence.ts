import type {
  DocumentReference,
  DocumentSnapshot,
} from '@google-cloud/firestore';
import { ingestionUuidSchema, type StopCode } from '@job-scout/core';
import { operationCost } from './command-resources.ts';
import {
  IngestionRepositoryError,
  type Fence,
  type Lease,
  type LeaseResult,
} from './contracts.ts';
import type { ingestionDocuments } from './documents.ts';
import {
  MAX_RECORDS,
  SOURCES,
  readControl,
  readRun,
  readSource,
  sameFence,
  validateLease,
  type Control,
} from './documents.ts';
import { interruptRun } from './run-state.ts';
import {
  aggregateCountReadCost,
  type IngestionStorage,
  type IngestionTransaction,
} from './transaction.ts';

const LEASE_MS = 480_000;

export function currentFence(control: Control): Lease | null {
  if (control.lease === null) {
    return null;
  }
  return {
    datasetId: control.datasetId,
    generation: control.generation,
    ...control.lease,
  };
}

export function canUseLease(
  control: Control | null,
  lease: Fence,
  now: string,
): control is Control {
  if (control === null) {
    return false;
  }
  const active = currentFence(control);
  return active !== null && sameFence(active, lease) && now < active.expiresAt;
}

export function verifyLease(
  control: Control | null,
  lease: Fence,
  now: string,
): Control {
  if (!canUseLease(control, lease, now)) {
    throw new IngestionRepositoryError('lease_lost');
  }
  return control;
}

export function requireOpen(control: Control): void {
  if (control.cleanup.kind === 'pending') {
    throw new IngestionRepositoryError(control.cleanup.reason);
  }
}

export function mutationReason(
  outcome: { kind: 'refused'; reason: StopCode } | { kind: 'uncertain' },
): StopCode {
  return outcome.kind === 'refused' ? outcome.reason : 'commit_uncertain';
}

export function leaseRecheck(
  storage: IngestionStorage,
  ref: DocumentReference,
  expected: Fence,
) {
  return async (get: (ref: DocumentReference) => Promise<DocumentSnapshot>) => {
    const control = readControl(await get(ref));
    return canUseLease(control, expected, storage.now());
  };
}

function initialControl(datasetId: string): Control {
  return {
    datasetId,
    generation: 0,
    cleanup: { kind: 'clear' },
    lease: null,
    activeRunId: null,
    firstAdmittedRunId: null,
    retainedCounts: {
      jobicy: 0,
      himalayas: 0,
      greenhouse: 0,
      ashby: 0,
      lever: 0,
    },
    deletionGaps: {
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
      lever: false,
    },
    pilotFingerprint: null,
    admittedSlotMask: 0,
  };
}

type Documents = ReturnType<typeof ingestionDocuments>;

function totalMaxRecords(): number {
  let total = 0;
  for (const source of SOURCES) {
    total += MAX_RECORDS[source];
  }
  return total;
}

function acquireLeaseReadReserve(): number {
  const totalCountReads = aggregateCountReadCost(totalMaxRecords());
  let perSourceCountReads = 0;
  for (const source of SOURCES) {
    perSourceCountReads += aggregateCountReadCost(MAX_RECORDS[source]);
  }
  // 1 control + total count + per-source counts + source docs + activeRun/activeSource.
  const perAttemptReads =
    1 + totalCountReads + perSourceCountReads + SOURCES.length + 2;
  return 2 * perAttemptReads + 2;
}

async function reconcileCounts(
  tx: IngestionTransaction,
  docs: Documents,
  control: Control,
) {
  const totalCount = await tx.count(docs.vacancies, totalMaxRecords());
  const counts = new Map<(typeof SOURCES)[number], number>();
  let perSourceTotal = 0;
  for (const source of SOURCES) {
    const sourceCount = await tx.count(
      docs.vacancies.where('source', '==', source),
      MAX_RECORDS[source],
    );
    counts.set(source, sourceCount);
    perSourceTotal += sourceCount;
  }
  if (totalCount !== perSourceTotal) {
    throw new IngestionRepositoryError('unusable_record');
  }
  for (const source of SOURCES) {
    const sourceCount = counts.get(source) ?? 0;
    const sourceState = readSource(await tx.get(docs.source(source)), source);
    if (
      (sourceState?.retainedCount ?? 0) !== sourceCount ||
      control.retainedCounts[source] !== sourceCount
    ) {
      throw new IngestionRepositoryError('unusable_record');
    }
  }
}

export function createLeaseOperations(
  storage: IngestionStorage,
  docs: Documents,
) {
  async function acquireLease(token: string): Promise<LeaseResult> {
    if (!ingestionUuidSchema.safeParse(token).success) {
      return { ok: false, reason: 'invalid_input' };
    }
    let chosenDataset: string | undefined;
    const result = await storage.mutate<Lease>({
      reference: docs.control,
      bucket: 'work',
      cost: operationCost(acquireLeaseReadReserve(), 6),
      async execute(tx) {
        const existing = readControl(await tx.get(docs.control));
        const old = existing?.lease;
        if (
          old !== null &&
          old !== undefined &&
          storage.now() < old.expiresAt
        ) {
          throw new IngestionRepositoryError('overlap');
        }
        if (existing === null) {
          chosenDataset ??= storage.clocks.createDatasetId();
          if (!ingestionUuidSchema.safeParse(chosenDataset).success) {
            throw new IngestionRepositoryError('invalid_input');
          }
        }
        const control = existing ?? initialControl(chosenDataset ?? '');
        await reconcileCounts(tx, docs, control);
        const runId = control.activeRunId;
        const activeRef = runId === null ? null : docs.runs.doc(runId);
        const active =
          activeRef === null
            ? null
            : readRun(await tx.get(activeRef), control.datasetId);
        const oldLease = currentFence(control);
        const activeSource = active?.sources[0]?.source ?? 'jobicy';
        const sourceRef = docs.source(activeSource);
        const source =
          active === null
            ? null
            : readSource(await tx.get(sourceRef), activeSource);
        const now = storage.now();
        if (oldLease !== null && now < oldLease.expiresAt) {
          throw new IngestionRepositoryError('overlap');
        }
        if (activeRef !== null) {
          if (
            active?.result !== 'running' ||
            source === null ||
            oldLease === null ||
            !sameFence(active.fence, oldLease) ||
            now < active.startedAt
          ) {
            throw new IngestionRepositoryError('unusable_record');
          }
          const interrupted = interruptRun(active, source, now);
          tx.put(activeRef, interrupted.run);
          tx.put(sourceRef, interrupted.source);
        }
        const expiresAt = new Date(Date.parse(now) + LEASE_MS).toISOString();
        const lease = { token, expiresAt };
        tx.put(docs.control, { ...control, lease, activeRunId: null });
        return {
          ...lease,
          datasetId: control.datasetId,
          generation: control.generation,
        };
      },
      prove(snapshot, attempted) {
        const control = readControl(snapshot);
        const lease = control === null ? null : currentFence(control);
        if (
          lease !== null &&
          attempted !== undefined &&
          sameFence(lease, attempted) &&
          lease.expiresAt === attempted.expiresAt &&
          storage.now() < lease.expiresAt
        ) {
          return { kind: 'confirmed', result: lease };
        }
        if (lease === null || lease.expiresAt <= storage.now()) {
          return { kind: 'absent' };
        }
        return { kind: 'mismatch' };
      },
    });
    if (result.kind === 'confirmed') {
      return { ok: true, lease: result.result };
    }
    return { ok: false, reason: mutationReason(result) };
  }

  async function releaseLease(input: Lease): Promise<void> {
    const lease = validateLease(input);
    const result = await storage.mutate<boolean>({
      reference: docs.control,
      bucket: 'finalization',
      cost: operationCost(4, 2),
      async execute(tx) {
        const control = verifyLease(
          readControl(await tx.get(docs.control)),
          lease,
          storage.now(),
        );
        if (control.activeRunId !== null) {
          throw new IngestionRepositoryError('overlap');
        }
        tx.put(docs.control, { ...control, lease: null });
        return true;
      },
      prove(snapshot, attempted) {
        const control = readControl(snapshot);
        if (
          control?.datasetId !== lease.datasetId ||
          control.generation !== lease.generation
        ) {
          return { kind: 'mismatch' };
        }
        if (
          attempted === true &&
          control.activeRunId === null &&
          control.lease === null
        ) {
          return { kind: 'confirmed', result: true };
        }
        return canUseLease(control, lease, storage.now())
          ? { kind: 'absent' }
          : { kind: 'mismatch' };
      },
    });
    if (result.kind !== 'confirmed') {
      throw new IngestionRepositoryError(mutationReason(result));
    }
  }
  return { acquireLease, releaseLease };
}
