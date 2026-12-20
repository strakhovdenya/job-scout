import {
  FieldPath,
  type DocumentReference,
  type Transaction,
} from '@google-cloud/firestore';
import {
  fixtureSourceAuthorityRecordSchema,
  sourceRankingLimit,
  sourceRankingCampaign,
  sourceRankingRetention,
  type SourceRankingSlot,
} from '@job-scout/core';
import { exactFields } from '../ingestion/documents.ts';
import type { OperationCost } from '../ingestion/contracts.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import { acquisitionSchema, ownerSchema } from './documents.ts';
import {
  decisionsAttemptMatches,
  decisionsAttemptSchema,
  decisionsProofSchema,
  decisionsWorkSchema,
} from './ranking-decisions-records.ts';
import type { ScreeningStorage } from './repository-storage.ts';
import {
  sourceWorkKey,
  type sourceRankingRecords,
} from './source-ranking-records.ts';
import { documentValue } from './transactions.ts';

export const cleanupMemberBound = { reads: 104, writes: 2, deletes: 48 };
type CleanStatus = 'verified' | 'incomplete' | 'corrupt';

export interface SourceCleanupInput {
  readonly deadlineMs: number;
  readonly remaining: OperationCost;
  readonly limit: number;
  readonly continuation: string | null;
  readonly authorityContinuation?: string | null;
}

export interface SourceCleanupResult {
  readonly kind: CleanStatus;
  readonly continuation: string | null;
  readonly authorityContinuation?: string | null;
}

export async function cleanSourceDerivatives(
  input: SourceCleanupInput,
  storage: ScreeningStorage,
  records: ReturnType<typeof sourceRankingRecords>,
): Promise<SourceCleanupResult> {
  const { namespace, controls, documents } = storage;
  const db = documents.ownerRef.firestore;
  let continuation = input.continuation;
  let authorityContinuation = input.authorityContinuation ?? null;
  const limit = Math.min(
    input.limit,
    sourceRankingLimit,
    Math.floor((input.remaining.reads - 1) / cleanupMemberBound.reads),
    Math.floor(input.remaining.deletes / cleanupMemberBound.deletes),
    Math.floor(input.remaining.writes / cleanupMemberBound.writes),
  );
  const open = () =>
    !controls.signal.aborted && controls.now() < input.deadlineMs;
  if (
    !open() ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    [continuation, authorityContinuation].some(
      (cursor) => cursor !== null && !/^[a-f0-9]{64}$/u.test(cursor),
    )
  ) {
    return { kind: 'incomplete', continuation, authorityContinuation };
  }

  const run = <T>(
    maxAttempts: number,
    action: (tx: Transaction) => Promise<T>,
  ) =>
    controls.io
      ? controls.io.runTransaction(maxAttempts, action)
      : db.runTransaction(action, { maxAttempts });
  const prefix = namespace + '-';
  const query = db
    .collection('screeningSourceInventory')
    .orderBy(FieldPath.documentId())
    .endBefore(prefix + 'g');
  const bounded = <T>(effect: () => Promise<T>) =>
    storage.operations.bounded(input.deadlineMs, effect);

  async function erase(id: string): Promise<CleanStatus> {
    return bounded(() =>
      run(1, async (tx) => {
        const root = await records.inventory(tx, id);
        if (!root || root.erasing) {
          return 'verified';
        }
        const vacancy = readVacancy(
          await tx.get(records.ingestion.vacancies.doc(id)),
        );
        const authorityRef = records.authorityRef(id);
        const authority = documentValue(
          await tx.get(authorityRef),
          fixtureSourceAuthorityRecordSchema,
        )?.evidence;
        const owner = documentValue(
          await tx.get(documents.ownerRef),
          ownerSchema,
        );
        const utc = controls.utcNow();
        const revoked =
          authority?.state === 'withdrawn' || authority?.state === 'purged';
        const due =
          !vacancy ||
          utc >= Math.min(root.expiresAt, sourceRankingRetention(vacancy)) ||
          revoked;
        const slots = due
          ? [root.predecessor, root.current]
          : [root.predecessor];
        const refs = new Map<string, DocumentReference>();
        function add(ref: DocumentReference) {
          refs.set(ref.path, ref);
        }
        async function collect(slot: SourceRankingSlot) {
          const work = documents.workRef(slot.workKey);
          const row = documentValue(await tx.get(work), decisionsWorkSchema);
          if (
            row?.identity.caseId !== id ||
            row.identity.datasetId !== storage.storeIdentity.datasetId ||
            row.identity.campaignId !== sourceRankingCampaign ||
            sourceWorkKey(namespace, row.identity) !== slot.workKey
          ) {
            return 'corrupt';
          }
          add(work);
          for (const entry of row.participations) {
            if (owner?.claimed?.attemptId === entry.attemptId) {
              return 'incomplete';
            }
            const attemptRef = documents.attemptRef(entry.attemptId);
            const attempt = documentValue(
              await tx.get(attemptRef),
              decisionsAttemptSchema,
            );
            if (
              attempt?.workKey !== slot.workKey ||
              !decisionsAttemptMatches(row, attempt)
            ) {
              return 'corrupt';
            }
            add(attemptRef);
          }
          const acquisitions = due
            ? slot.acquisitions
            : slot.acquisitions.filter(
                (proof) => !root?.current.acquisitions.includes(proof),
              );
          for (const key of slot.proofs) {
            const ref = db.collection('screeningOperations').doc(key);
            const proofDoc = await tx.get(ref);
            if (proofDoc.exists) {
              const { value } = exactFields(proofDoc.data(), [
                'digest',
                'value',
              ]);
              const proof = decisionsProofSchema.safeParse(value);
              if (
                !proof.success ||
                (proof.data.workKey !== slot.workKey &&
                  !row.participations.some(
                    ({ attemptId }) => attemptId === proof.data.attemptId,
                  ))
              ) {
                return 'corrupt';
              }
            }
            add(ref);
          }
          for (const key of acquisitions) {
            const ref = db.collection('screeningOperations').doc(key);
            const document = await tx.get(ref);
            if (document.exists) {
              const { value } = exactFields(document.data(), [
                'digest',
                'value',
              ]);
              const acquired = acquisitionSchema.safeParse(value);
              if (!acquired.success) {
                return 'corrupt';
              }
              if (
                owner?.active?.token === acquired.data.lease.token &&
                owner.active.generation === acquired.data.lease.generation
              ) {
                return 'incomplete';
              }
            }
            add(ref);
          }
          return 'verified';
        }
        for (const slot of slots) {
          if (slot) {
            const status = await collect(slot);
            if (status !== 'verified') {
              return status;
            }
          }
        }
        if (!open()) {
          return 'incomplete';
        }
        if (due && (!revoked || !vacancy)) {
          add(authorityRef);
        }
        if (refs.size > 0) {
          tx.set(records.inventoryRef(id), {
            ...root,
            erasing: { due, paths: [...refs.keys()] },
          });
          for (const ref of refs.values()) {
            tx.delete(ref);
          }
        }
        return 'verified';
      }),
    );
  }

  async function finish(id: string): Promise<CleanStatus> {
    return bounded(() =>
      run(1, async (tx) => {
        const root = await records.inventory(tx, id);
        if (!root?.erasing) {
          return 'verified';
        }
        const { erasing, ...retained } = root;
        for (const path of erasing.paths) {
          if (!open() || (await tx.get(db.doc(path))).exists) {
            return 'incomplete';
          }
        }
        if (!open()) {
          return 'incomplete';
        }
        const ref = records.inventoryRef(id);
        if (erasing.due) {
          tx.delete(ref);
        } else {
          tx.set(ref, { ...retained, predecessor: null });
        }
        return 'verified';
      }),
    );
  }

  async function sweepAuthority(reads: number, deletes: number) {
    const limit = Math.min(
      sourceRankingLimit,
      Math.floor((reads - 1) / 4),
      deletes,
    );
    if (limit < 1 || !open()) {
      return false;
    }
    const authorityQuery = db
      .collection('screeningSourceAuthority')
      .orderBy(FieldPath.documentId())
      .endBefore(prefix + 'g');
    const page = await bounded(() =>
      (authorityContinuation
        ? authorityQuery.startAfter(prefix + authorityContinuation)
        : authorityQuery.startAt(prefix)
      )
        .limit(limit + 1)
        .get(),
    );
    for (const doc of page.docs.slice(0, limit)) {
      const id = doc.id.slice(prefix.length);
      if (!open()) {
        return false;
      }
      const removed = await bounded(() =>
        run(1, async (tx) => {
          const vacancy = await tx.get(records.ingestion.vacancies.doc(id));
          if (
            vacancy.exists ||
            (await tx.get(records.inventoryRef(id))).exists ||
            !open()
          ) {
            return false;
          }
          tx.delete(doc.ref);
          return true;
        }),
      );
      if (
        removed &&
        (
          await bounded(() =>
            controls.io ? controls.io.readStep(doc.ref) : doc.ref.get(),
          )
        ).exists
      ) {
        return false;
      }
      authorityContinuation = id;
    }
    if (page.size > limit) {
      return false;
    }
    authorityContinuation = null;
    return true;
  }

  try {
    const page = await bounded(() =>
      (continuation
        ? query.startAfter(prefix + continuation)
        : query.startAt(prefix)
      )
        .limit(limit + 1)
        .get(),
    );
    for (const rootDoc of page.docs.slice(0, limit)) {
      if (!open()) {
        return { kind: 'incomplete', continuation };
      }
      const id = rootDoc.id.slice(prefix.length);
      const erased = await erase(id);
      const kind = erased === 'verified' ? await finish(id) : erased;
      if (kind !== 'verified') {
        return { kind, continuation };
      }
      continuation = id;
    }
    if (page.size > limit) {
      return { kind: 'incomplete', continuation, authorityContinuation };
    }
    continuation = null;
    const swept = await sweepAuthority(
      input.remaining.reads - page.size * cleanupMemberBound.reads - 1,
      input.remaining.deletes - page.size * cleanupMemberBound.deletes,
    );
    return {
      kind: swept ? 'verified' : 'incomplete',
      continuation,
      authorityContinuation,
    };
  } catch {
    return { kind: 'incomplete', continuation, authorityContinuation };
  }
}
