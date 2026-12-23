import { hashIngestionJson } from '@job-scout/core';
import type {
  ScreeningAttempt,
  ScreeningAttemptIdentityV3,
  ScreeningWorkIdentity,
  ScreeningWorkRow,
} from './contracts.ts';
import {
  attemptDocumentV3Schema,
  requestOf,
  storedWorkV3Schema,
  type StoredAttemptV3,
  type StoredWorkV3,
} from './documents-v3.ts';
import {
  attemptDocumentSchema,
  findClaim,
  workSchema,
  type Owner,
  type StoredAttempt,
  type Work,
} from './documents.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

import { same, type ScreeningStorage } from './repository-storage.ts';

export function createScreeningRecords(storage: ScreeningStorage) {
  const { documents } = storage;
  const { workKey, workRef, attemptRef } = documents;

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

  async function currentAttempt(
    tx: ScreeningTransaction,
    owner: Owner,
    row: Work,
    attemptId: string,
  ) {
    const attempt = row.attempts.at(-1);
    const claim = findClaim(owner, attemptId);
    if (
      attempt?.id !== attemptId ||
      claim?.attemptId !== attemptId ||
      claim.workKey !== workKey(row.identity) ||
      claim.scopeId !== attempt.scopeId ||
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
    const claim = findClaim(owner, attemptId);
    if (
      !attempt ||
      claim?.schemaVersion !== 3 ||
      claim.attemptId !== attemptId ||
      attempt.id !== attemptId ||
      claim.scopeId !== attempt.scopeId ||
      owner.generation !== attempt.ownerGeneration ||
      owner.active?.logicalCommandId !== attempt.logicalCommandId ||
      (identity && !matchesGroup(attempt, identity))
    ) {
      refuse('stale_attempt');
    }
    return attempt;
  }

  return {
    exactWork,
    saveWork,
    currentAttempt,
    saveWorkV3,
    saveAttemptV3,
    readGroupRows,
    matchesParticipation,
    matchesGroup,
    ownedGroup,
  };
}

export function attemptView(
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

export function workView(work: Work): ScreeningWorkRow {
  return {
    ...work,
    attempts: work.attempts.map((attempt) =>
      attemptView(attempt, work.accepted),
    ),
  };
}

export function attemptDocument(row: Work, entry: StoredAttempt) {
  return { workIdentity: hashIngestionJson(row.identity), entry };
}

export function publicAttempt({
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

export type ScreeningRecords = ReturnType<typeof createScreeningRecords>;
