import type { Firestore } from '@google-cloud/firestore';
import {
  hashIngestionJson,
  ingestionCountSchema,
  ingestionUuidSchema,
  screeningLimits,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  sourceRankingRetention,
} from '@job-scout/core';
import {
  exactFields,
  ingestionDocuments,
  parseStored,
  readControl,
  readSource,
} from '../ingestion/documents.ts';
import { verifyLease } from '../ingestion/fence.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import type { Lease } from '../ingestion/contracts.ts';
import type { ScreeningTarget } from './contracts.ts';
import { commandSchema, quotaSchema } from './documents.ts';
import { screeningStoreIds } from './repository.ts';

export async function readForegroundFixtureAllowance(
  db: Firestore,
  target: ScreeningTarget,
) {
  if (target.role !== 'fixtures' || target.config.providerMode !== 'offline') {
    return null;
  }
  const { snapshot } = screeningStoreIds(target);
  const result = await db
    .collection('screeningQuota')
    .where('storeIdentity', '==', snapshot)
    .limit(2)
    .get();
  if (result.size !== 1) {
    return null;
  }
  const quota = quotaSchema.safeParse(result.docs[0]?.data());
  if (
    !quota.success ||
    quota.data.closed ||
    quota.data.datasetId !== target.datasetId ||
    !quota.data.meterBinding
  ) {
    return null;
  }
  return {
    allowance: quota.data.allowance,
    meterBinding: quota.data.meterBinding,
  };
}

function parseSnapshot(input: unknown) {
  const { digest, bytes } = exactFields(input, ['digest', 'bytes']);
  return {
    digest: parseStored(screeningRequestDigestSchema, digest),
    bytes: parseStored(ingestionCountSchema.min(1), bytes),
  };
}

function parseActive(input: unknown) {
  const { token, untilMs } = exactFields(input, ['token', 'untilMs']);
  return {
    token: parseStored(ingestionUuidSchema, token),
    untilMs: parseStored(screeningQuotaTimeSchema, untilMs),
  };
}

function parseSession(input: unknown) {
  const { binding, createdAtMs, active, snapshot, commandCount, durationMs } =
    exactFields(input, [
      'binding',
      'createdAtMs',
      'active',
      'snapshot',
      'commandCount',
      'durationMs',
    ]);
  return {
    binding: parseStored(screeningRequestDigestSchema, binding),
    createdAtMs: parseStored(screeningQuotaTimeSchema, createdAtMs),
    active: active === null ? null : parseActive(active),
    snapshot: snapshot === null ? null : parseSnapshot(snapshot),
    commandCount: parseStored(
      ingestionCountSchema.max(screeningLimits.maxCommandCount),
      commandCount,
    ),
    durationMs: parseStored(
      ingestionCountSchema.max(screeningLimits.commandMs),
      durationMs,
    ),
  };
}

export async function readForegroundDataset(db: Firestore) {
  return (
    readControl(await ingestionDocuments(db).control.get())?.datasetId ?? null
  );
}

export function expireForegroundVacancies(
  db: Firestore,
  input: {
    datasetId: string;
    lease: Lease;
    utcNow: () => number;
    limit: number;
  },
) {
  const docs = ingestionDocuments(db);
  return db.runTransaction(
    async (tx) => {
      const control = readControl(await tx.get(docs.control));
      const sourceRef = docs.source('jobicy');
      const source = readSource(await tx.get(sourceRef), 'jobicy');
      const now = input.utcNow();
      if (control?.datasetId !== input.datasetId) {
        return null;
      }
      verifyLease(control, input.lease, new Date(now).toISOString());
      if (
        !source &&
        control.cleanup.kind === 'clear' &&
        control.retainedCounts.jobicy === 0
      ) {
        return 0;
      }
      if (
        (control.cleanup.kind === 'pending' &&
          control.cleanup.reason !== 'cleanup_pending') ||
        source?.retainedCount !== control.retainedCounts.jobicy ||
        source.retainedCount > input.limit
      ) {
        return null;
      }
      const page = await tx.get(
        docs.vacancies.where('source', '==', 'jobicy').limit(input.limit + 1),
      );
      if (page.size !== source.retainedCount) {
        return null;
      }
      const expired = [];
      for (const document of page.docs) {
        const vacancy = readVacancy(document);
        if (vacancy?.identity.recordId !== document.id) {
          return null;
        }
        if (now >= sourceRankingRetention(vacancy)) {
          expired.push(document.ref);
        }
      }
      if (expired.length > 0) {
        verifyLease(
          control,
          input.lease,
          new Date(input.utcNow()).toISOString(),
        );
        for (const ref of expired) {
          tx.delete(ref);
        }
        const count = source.retainedCount - expired.length;
        tx.update(sourceRef, { retainedCount: count });
        tx.update(docs.control, {
          'retainedCounts.jobicy': count,
          cleanup: { kind: 'pending', reason: 'cleanup_pending' },
        });
      }
      return expired.length > 0 || control.cleanup.kind === 'pending'
        ? 'pending'
        : 0;
    },
    { maxAttempts: 1 },
  );
}

export function finishForegroundCleanup(
  db: Firestore,
  input: { datasetId: string; lease: Lease; utcNow: () => number },
) {
  const docs = ingestionDocuments(db);
  return db.runTransaction(
    async (tx) => {
      const control = verifyLease(
        readControl(await tx.get(docs.control)),
        input.lease,
        new Date(input.utcNow()).toISOString(),
      );
      const source = readSource(await tx.get(docs.source('jobicy')), 'jobicy');
      if (
        control.datasetId !== input.datasetId ||
        control.cleanup.kind !== 'pending' ||
        control.cleanup.reason !== 'cleanup_pending' ||
        source?.retainedCount !== control.retainedCounts.jobicy
      ) {
        return false;
      }
      tx.update(docs.control, { cleanup: { kind: 'clear' } });
      return true;
    },
    { maxAttempts: 1 },
  );
}

export function foregroundSessionStore(
  db: Firestore,
  input: {
    readonly datasetId: string;
    readonly sessionId: string;
    readonly binding: string;
    readonly token: string;
    readonly elapsedMs: number;
    readonly utcNow: () => number;
    readonly monotonicNow: () => number;
  },
) {
  const { datasetId, sessionId, binding, token, utcNow } = input;
  const started = input.monotonicNow();
  const control = ingestionDocuments(db).control;
  const ref = db
    .collection('foregroundSessions')
    .doc(hashIngestionJson([datasetId, sessionId]));

  async function acquire() {
    return db.runTransaction(
      async (tx) => {
        const dataset = readControl(await tx.get(control));
        const document = await tx.get(ref);
        const now = utcNow();
        if (dataset !== null && dataset.datasetId !== datasetId) {
          return null;
        }
        const previous = document.exists ? parseSession(document.data()) : null;
        if (
          previous &&
          (previous.binding !== binding ||
            previous.createdAtMs > now ||
            (previous.active && previous.active.untilMs > now))
        ) {
          return null;
        }
        const next = parseSession({
          binding,
          createdAtMs: previous?.createdAtMs ?? now,
          active: { token, untilMs: now + input.elapsedMs },
          snapshot: previous?.snapshot ?? null,
          commandCount: previous?.commandCount ?? 0,
          durationMs: previous?.active
            ? input.elapsedMs
            : (previous?.durationMs ?? 0),
        });
        tx.set(ref, next);
        return next;
      },
      { maxAttempts: 2 },
    );
  }

  function commandId(index: number) {
    return sessionId + '-ranking-' + String(index);
  }

  async function prepareNextCommand(
    target: ScreeningTarget,
    requestLimit: number,
  ) {
    const { namespace } = screeningStoreIds(target);
    return db.runTransaction(
      async (tx) => {
        const current = parseSession((await tx.get(ref)).data());
        if (
          current.active?.token !== token ||
          utcNow() >= current.active.untilMs ||
          current.commandCount >= screeningLimits.maxCommandCount
        ) {
          return null;
        }
        const commandRefs = Array.from(
          { length: current.commandCount },
          (_, index) =>
            db
              .collection('screeningCommands')
              .doc(hashIngestionJson([namespace, commandId(index)])),
        );
        let requests = requestLimit;
        if (commandRefs.length > 0) {
          for (const document of await tx.getAll(...commandRefs)) {
            const command = commandSchema.safeParse(document.data());
            if (!command.success || command.data.lastClosedAt === null) {
              return null;
            }
            requests -= command.data.debit.requests;
          }
        }
        if (requests <= 0) {
          return null;
        }
        tx.update(ref, { commandCount: current.commandCount + 1 });
        return { logicalCommandId: commandId(current.commandCount), requests };
      },
      { maxAttempts: 1 },
    );
  }

  async function isCurrent() {
    const current = parseSession((await ref.get()).data());
    return current.active?.token === token && utcNow() < current.active.untilMs;
  }

  async function recordSnapshot(value: ReturnType<typeof parseSnapshot>) {
    return db.runTransaction(
      async (tx) => {
        const current = parseSession((await tx.get(ref)).data());
        if (
          current.active?.token !== token ||
          utcNow() >= current.active.untilMs ||
          (current.snapshot && current.snapshot.digest !== value.digest)
        ) {
          return false;
        }
        tx.update(ref, { snapshot: parseSnapshot(value) });
        return true;
      },
      { maxAttempts: 2 },
    );
  }

  async function release() {
    return db.runTransaction(
      async (tx) => {
        const current = parseSession((await tx.get(ref)).data());
        if (current.active?.token !== token) {
          return false;
        }
        const elapsed = Math.max(0, Math.ceil(input.monotonicNow() - started));
        tx.update(ref, {
          active: null,
          durationMs: Math.min(input.elapsedMs, current.durationMs + elapsed),
        });
        return true;
      },
      { maxAttempts: 2 },
    );
  }

  return {
    acquire,
    recordSnapshot,
    release,
    prepareNextCommand,
    commandId,
    isCurrent,
  };
}
