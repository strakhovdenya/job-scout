import { FieldPath, type DocumentReference } from '@google-cloud/firestore';
import {
  canonicalIngestionJson,
  errorClassSchema,
  hashIngestionJson,
  ingestionInstantSchema,
  ingestionRunSchema,
  ingestionUuidSchema,
  sourceKeySchema,
  stopCodesSchema,
  workOutcomeSchema,
  type IngestionRun,
  type SourceHealth,
  type SourceKey,
  type StopCode,
} from '@job-scout/core';
import { operationCost } from './command-resources.ts';
import {
  IngestionFinalizationUncertain,
  IngestionRepositoryError,
  type Admission,
  type Lease,
  type Page,
  type ResumeCollectionInput,
  type RunConclusion,
  type StartRunResult,
  type TrackConclusion,
} from './contracts.ts';
import {
  emptySource,
  exactFields,
  MAX_HISTORY,
  parseStored,
  publicHealth,
  publicRun,
  readControl,
  readRun,
  readSource,
  sameFence,
  SOURCES,
  validateLease,
  type Control,
  type StoredRun,
  type StoredSource,
  type ingestionDocuments,
} from './documents.ts';
import {
  leaseRecheck,
  mutationReason,
  requireOpen,
  verifyLease,
} from './fence.ts';
import { isRunSeed, settleRun, sourceProgress } from './run-state.ts';
import type { IngestionStorage, IngestionTransaction } from './transaction.ts';

type Documents = ReturnType<typeof ingestionDocuments>;

function refuse(reason: StopCode): never {
  throw new IngestionRepositoryError(reason);
}

function policyFingerprint(run: IngestionRun): string | null {
  const entry = run.sources[0];
  const settings = entry?.effectiveSettings;
  const policy = settings?.snapshot?.policy ?? null;
  const revision = settings?.policyRevision ?? null;
  if (!entry || policy === null || revision === null) {
    return null;
  }
  return hashIngestionJson([
    'ingestion-policy-v1',
    entry.source,
    revision,
    policy,
  ]);
}

export function sourceGate(
  source: StoredSource,
  run: StoredRun,
  phase: 'feed' | 'status',
  now: string,
): void {
  const { effectiveSettings } = sourceProgress(run).summary;
  if (effectiveSettings.kind !== 'fixture_ready') {
    refuse(effectiveSettings.blockReason ?? 'invalid_settings');
  }
  const { snapshot } = effectiveSettings;
  if (!snapshot?.policy || now >= snapshot.policy.validUntil) {
    refuse('policy_expired');
  }
  if (source.lastPolicyFingerprint !== policyFingerprint(run)) {
    refuse('policy_blocked');
  }
  if (source.blockedReason !== null) {
    refuse(source.blockedReason);
  }
  if (source.retryReceiptUncertain !== null) {
    refuse('commit_uncertain');
  }
  if (phase === 'feed' && source.suspensionReason !== null) {
    refuse('blocked');
  }
  if (
    phase === 'feed' &&
    (source.statusApplication.recoveryRequired ||
      source.statusApplication.batch !== null)
  ) {
    refuse('blocked');
  }
  // The validated profile covers status attempts and bytes up to this capacity.
  if (source.retainedCount > snapshot.budgets.maxRetainedRecords) {
    refuse('invalid_settings');
  }
  const wait =
    phase === 'feed'
      ? source.collection.retryNotBefore
      : source.status.retryNotBefore;
  if (wait !== null && wait > now) {
    refuse('rate_wait');
  }
}

export async function readActiveRun(
  tx: IngestionTransaction,
  docs: Documents,
  storage: IngestionStorage,
  lease: Lease,
  runId: string,
) {
  const control = verifyLease(
    readControl(await tx.get(docs.control)),
    lease,
    storage.now(),
  );
  if (control.activeRunId !== runId) {
    refuse('step_conflict');
  }
  const ref = docs.runs.doc(runId);
  const run = readRun(await tx.get(ref), lease.datasetId);
  if (run?.result !== 'running' || !sameFence(run.fence, lease)) {
    refuse('unusable_record');
  }
  return { control, ref, run };
}

export async function requireSource(
  tx: IngestionTransaction,
  docs: Documents,
  control: Control,
  sourceKey: SourceKey = 'jobicy',
) {
  const ref = docs.source(sourceKey);
  const source = readSource(await tx.get(ref), sourceKey);
  if (source?.retainedCount !== control.retainedCounts[sourceKey]) {
    refuse('unusable_record');
  }
  return { source, ref };
}

export function writeRun(
  tx: IngestionTransaction,
  ref: DocumentReference,
  run: StoredRun,
): void {
  if (
    !ingestionRunSchema.safeParse(publicRun(run)).success ||
    Buffer.byteLength(JSON.stringify(run)) > 16 * 1024
  ) {
    refuse('unusable_record');
  }
  tx.put(ref, run);
}

function parseTrack(input: unknown): TrackConclusion {
  const { outcome, errorClass } = exactFields(input, ['outcome', 'errorClass']);
  const track = {
    outcome: parseStored(workOutcomeSchema, outcome),
    errorClass: parseStored(errorClassSchema.nullable(), errorClass),
  };
  if (
    track.errorClass !== null &&
    track.outcome !== 'failed' &&
    track.outcome !== 'partial'
  ) {
    refuse('invalid_input');
  }
  return track;
}

function parseConclusion(input: unknown): RunConclusion {
  try {
    const { kind, sources } = exactFields(input, ['kind', 'sources']);
    if (
      (kind !== 'finish' && kind !== 'cancel') ||
      !Array.isArray(sources) ||
      sources.length !== 1
    ) {
      refuse('invalid_input');
    }
    const { source, collection, status, feedRemainder, stopCodes } =
      exactFields(sources[0], [
        'source',
        'collection',
        'status',
        'feedRemainder',
        'stopCodes',
      ]);
    const parsedSource = sourceKeySchema.safeParse(source);
    if (
      !parsedSource.success ||
      (feedRemainder !== 'known' && feedRemainder !== 'unknown')
    ) {
      refuse('invalid_input');
    }
    return {
      kind,
      sources: [
        {
          source: parsedSource.data,
          feedRemainder,
          collection: parseTrack(collection),
          status: parseTrack(status),
          stopCodes: parseStored(stopCodesSchema, stopCodes),
        },
      ],
    };
  } catch {
    return refuse('invalid_input');
  }
}

export function createRunOperations(
  storage: IngestionStorage,
  docs: Documents,
) {
  async function startRun(
    inputLease: Lease,
    input: IngestionRun,
  ): Promise<StartRunResult> {
    let lease: Lease;
    try {
      lease = validateLease(inputLease);
    } catch {
      return { kind: 'refused', reason: 'invalid_input' };
    }
    const parsed = ingestionRunSchema.safeParse(input);
    if (!parsed.success || !isRunSeed(parsed.data)) {
      return { kind: 'refused', reason: 'invalid_input' };
    }
    const seed = parsed.data;
    const ref = docs.runs.doc(seed.id);
    const fingerprint = hashIngestionJson([
      'ingestion-start-v1',
      lease.datasetId,
      lease.generation,
      lease.token,
      seed.id,
      seed,
    ]);
    const result = await storage.mutate<
      Extract<StartRunResult, { run: IngestionRun }>
    >({
      reference: ref,
      bucket: 'work',
      cost: operationCost(2 * (3 + MAX_HISTORY + 1) + 4, 6, 2),
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        const control = verifyLease(
          readControl(await tx.get(docs.control)),
          lease,
          storage.now(),
        );
        requireOpen(control);
        const existing = readRun(await tx.get(ref), control.datasetId);
        if (existing !== null) {
          if (
            control.activeRunId !== seed.id ||
            existing.result !== 'running' ||
            !sameFence(existing.fence, lease) ||
            existing.admissionFingerprint !== fingerprint
          ) {
            refuse('step_conflict');
          }
          verifyLease(control, lease, storage.now());
          return { kind: 'replayed', run: publicRun(existing) };
        }
        if (control.activeRunId !== null) {
          refuse('overlap');
        }
        const sourceKey = seed.sources[0].source;
        const sourceRef = docs.source(sourceKey);
        const source =
          readSource(await tx.get(sourceRef), sourceKey) ??
          emptySource(sourceKey);
        if (source.retainedCount !== control.retainedCounts[sourceKey]) {
          refuse('unusable_record');
        }
        const history = await tx.query(docs.runs, MAX_HISTORY + 1);
        let oldest: StoredRun | undefined;
        if (history.size > MAX_HISTORY) {
          refuse('history_capacity');
        }
        for (const document of history.docs) {
          const oldRun = readRun(document, control.datasetId);
          if (oldRun?.result === 'running') {
            refuse('unusable_record');
          }
          if (
            history.size === MAX_HISTORY &&
            oldRun !== null &&
            oldRun.id !== source.retryReceiptUncertain?.runId &&
            oldRun.id !== source.statusApplication.batch?.id.runId &&
            (oldest === undefined ||
              oldRun.startedAt < oldest.startedAt ||
              (oldRun.startedAt === oldest.startedAt && oldRun.id < oldest.id))
          ) {
            oldest = oldRun;
          }
        }
        if (history.size === MAX_HISTORY && oldest === undefined) {
          refuse('history_capacity');
        }
        const now = storage.now();
        verifyLease(control, lease, now);
        if (seed.startedAt > now) {
          refuse('invalid_input');
        }
        const { expiresAt: _expiresAt, ...fence } = lease;
        const run: StoredRun = {
          ...seed,
          fence,
          admissionFingerprint: fingerprint,
          sources: [
            { ...seed.sources[0], pendingStatusCount: source.retainedCount },
          ],
          progress: [
            { source: sourceKey, lastStep: null, outstandingAttempt: null },
          ],
          finalization: null,
        };
        if (oldest !== undefined) {
          tx.delete(docs.runs.doc(oldest.id));
        }
        writeRun(tx, ref, run);
        tx.put(sourceRef, {
          ...source,
          lastPolicyFingerprint:
            policyFingerprint(run) ?? source.lastPolicyFingerprint,
        });
        tx.put(docs.control, {
          ...control,
          activeRunId: seed.id,
          firstAdmittedRunId: control.firstAdmittedRunId ?? seed.id,
        });
        return { kind: 'started', run: publicRun(run) };
      },
      prove(snapshot) {
        const run = readRun(snapshot, lease.datasetId);
        if (run === null) {
          return { kind: 'absent' };
        }
        if (
          run.result !== 'running' ||
          !sameFence(run.fence, lease) ||
          run.admissionFingerprint !== fingerprint
        ) {
          return { kind: 'mismatch' };
        }
        return {
          kind: 'confirmed',
          result: { kind: 'replayed', run: publicRun(run) },
        };
      },
    });
    if (result.kind === 'confirmed') {
      return result.result;
    }
    if (result.kind === 'uncertain') {
      return { kind: 'uncertain', runId: seed.id, reason: 'commit_uncertain' };
    }
    return result;
  }

  async function finishRun(
    inputLease: Lease,
    id: string,
    input: RunConclusion,
  ): Promise<IngestionRun> {
    const lease = validateLease(inputLease);
    const conclusion = parseConclusion(input);
    const [sourceConclusion] = conclusion.sources;
    if (
      !ingestionUuidSchema.safeParse(id).success ||
      sourceConclusion === undefined
    ) {
      refuse('invalid_input');
    }
    const fingerprint = hashIngestionJson([
      'ingestion-finish-v1',
      lease.datasetId,
      lease.generation,
      lease.token,
      id,
      conclusion,
    ]);
    const ref = docs.runs.doc(id);
    const result = await storage.mutate<IngestionRun>({
      reference: ref,
      bucket: 'finalization',
      cost: operationCost(10, 6),
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        const control = verifyLease(
          readControl(await tx.get(docs.control)),
          lease,
          storage.now(),
        );
        const existing = readRun(await tx.get(ref), lease.datasetId);
        if (existing === null || !sameFence(existing.fence, lease)) {
          refuse('step_conflict');
        }
        if (
          existing.finalization?.kind === 'finished' &&
          existing.finalization.payloadFingerprint === fingerprint
        ) {
          return publicRun(existing);
        }
        if (existing.result !== 'running' || control.activeRunId !== id) {
          refuse('step_conflict');
        }
        const { source, ref: sourceRef } = await requireSource(
          tx,
          docs,
          control,
        );
        const now = storage.now();
        verifyLease(control, lease, now);
        if (now < existing.startedAt) {
          refuse('invalid_input');
        }
        const final = settleRun(
          existing,
          source,
          sourceConclusion,
          conclusion.kind === 'cancel',
          control.cleanup.kind === 'pending',
          now,
        );
        const run: StoredRun = {
          ...final.run,
          finalization: { kind: 'finished', payloadFingerprint: fingerprint },
        };
        writeRun(tx, ref, run);
        tx.put(sourceRef, final.source);
        tx.put(docs.control, { ...control, activeRunId: null });
        return publicRun(run);
      },
      prove(snapshot) {
        const run = readRun(snapshot, lease.datasetId);
        if (run === null || !sameFence(run.fence, lease)) {
          return { kind: 'mismatch' };
        }
        if (run.result === 'running') {
          return { kind: 'absent' };
        }
        if (
          run.finalization?.kind !== 'finished' ||
          run.finalization.payloadFingerprint !== fingerprint
        ) {
          return { kind: 'mismatch' };
        }
        return { kind: 'confirmed', result: publicRun(run) };
      },
    });
    if (result.kind === 'uncertain') {
      throw new IngestionFinalizationUncertain(id);
    }
    if (result.kind === 'refused') {
      refuse(result.reason);
    }
    return result.result;
  }

  async function resumeCollection(
    input: ResumeCollectionInput,
  ): Promise<Admission> {
    let lease: Lease;
    try {
      exactFields(input, ['lease', 'source', 'policyRevision']);
      lease = validateLease(input.lease);
      if (
        typeof input.policyRevision !== 'string' ||
        input.policyRevision.length === 0 ||
        input.policyRevision.length > 64
      ) {
        return { ok: false, reason: 'invalid_input' };
      }
    } catch {
      return { ok: false, reason: 'invalid_input' };
    }
    const sourceKey = input.source;
    const ref = docs.source(sourceKey);
    let expected: StoredSource | undefined;
    const result = await storage.mutate<boolean>({
      reference: ref,
      bucket: 'work',
      cost: operationCost(2 * (2 + MAX_HISTORY) + 4, 2),
      confirm: leaseRecheck(storage, docs.control, lease),
      async execute(tx) {
        const control = verifyLease(
          readControl(await tx.get(docs.control)),
          lease,
          storage.now(),
        );
        requireOpen(control);
        if (control.activeRunId !== null) {
          refuse('overlap');
        }
        const { source } = await requireSource(tx, docs, control, sourceKey);
        if (source.retryReceiptUncertain !== null) {
          refuse('commit_uncertain');
        }
        const history = await tx.query(
          docs.runs
            .orderBy('startedAt', 'desc')
            .orderBy(FieldPath.documentId(), 'desc'),
          MAX_HISTORY,
        );
        const policyRun = history.docs
          .map((doc) => readRun(doc, lease.datasetId))
          .find(
            (run) =>
              run !== null &&
              policyFingerprint(run) === source.lastPolicyFingerprint,
          );
        const effective = policyRun?.sources[0]?.effectiveSettings;
        const policy = effective?.snapshot?.policy ?? null;
        const now = storage.now();
        verifyLease(control, lease, now);
        if (
          effective?.kind !== 'fixture_ready' ||
          effective.policyRevision !== input.policyRevision ||
          policy === null ||
          now >= policy.validUntil
        ) {
          refuse('policy_blocked');
        }
        if (
          source.collection.retryNotBefore !== null &&
          now < source.collection.retryNotBefore
        ) {
          refuse('rate_wait');
        }
        expected = {
          ...source,
          collection: {
            ...source.collection,
            consecutiveFailures: 0,
            lastErrorClass: null,
          },
          consecutiveOperationalFailures: 0,
          blockedReason: null,
          suspensionReason: null,
        };
        tx.put(ref, expected);
        return true;
      },
      prove(snapshot, attempted) {
        const source = readSource(snapshot, sourceKey);
        if (
          attempted === true &&
          source !== null &&
          expected !== undefined &&
          canonicalIngestionJson(source) === canonicalIngestionJson(expected)
        ) {
          return { kind: 'confirmed', result: true };
        }
        return { kind: 'mismatch' };
      },
    });
    return result.kind === 'confirmed'
      ? { ok: true }
      : { ok: false, reason: mutationReason(result) };
  }

  return { startRun, finishRun, resumeCollection };
}

function cursorValue(after: unknown, limit: number) {
  if (
    typeof after !== 'string' ||
    after.length > 4_096 ||
    !/^[A-Za-z0-9_-]+$/u.test(after)
  ) {
    refuse('invalid_query');
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
  } catch {
    return refuse('invalid_query');
  }
  if (
    !Array.isArray(value) ||
    value.length !== 5 ||
    value[0] !== 'ingestion-runs-v1' ||
    value[2] !== limit ||
    Buffer.from(canonicalIngestionJson(value)).toString('base64url') !== after
  ) {
    refuse('invalid_query');
  }
  const dataset = ingestionUuidSchema.safeParse(value[1]);
  const time = ingestionInstantSchema.safeParse(value[3]);
  const run = ingestionUuidSchema.safeParse(value[4]);
  if (!dataset.success || !time.success || !run.success) {
    refuse('invalid_query');
  }
  return { datasetId: dataset.data, startedAt: time.data, id: run.data };
}

export function createReadOperations(
  storage: IngestionStorage,
  docs: Documents,
) {
  async function readHealth(): Promise<readonly SourceHealth[]> {
    return storage.inspect(operationCost(SOURCES.length), async (hold) => {
      const items: SourceHealth[] = [];
      for (const key of SOURCES) {
        hold.charge(operationCost(1));
        const source = readSource(await docs.source(key).get(), key);
        if (source !== null) {
          items.push(publicHealth(source));
        }
      }
      return items;
    });
  }

  async function listRuns(query: unknown): Promise<Page<IngestionRun>> {
    if (
      query === null ||
      typeof query !== 'object' ||
      Array.isArray(query) ||
      Object.keys(query).some((key) => key !== 'limit' && key !== 'after')
    ) {
      refuse('invalid_query');
    }
    const limit: unknown = Object.hasOwn(query, 'limit')
      ? Reflect.get(query, 'limit')
      : 20;
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      refuse('invalid_query');
    }
    const cursor = Object.hasOwn(query, 'after')
      ? cursorValue(Reflect.get(query, 'after'), limit)
      : null;
    return storage.inspect(operationCost(limit + 2), async (hold, query) => {
      hold.charge(operationCost(1));
      const control = readControl(await docs.control.get());
      if (cursor !== null && control?.datasetId !== cursor.datasetId) {
        refuse('invalid_query');
      }
      if (control === null) {
        return { items: [], next: null };
      }
      storage.check('work');
      let ordered = docs.runs
        .orderBy('startedAt', 'desc')
        .orderBy(FieldPath.documentId(), 'desc');
      if (cursor !== null) {
        ordered = ordered.startAfter(cursor.startedAt, cursor.id);
      }
      const result = await query(limit + 1, () =>
        ordered.limit(limit + 1).get(),
      );
      const items = result.docs.map((snapshot) => {
        const run = readRun(snapshot, control.datasetId);
        if (run === null) {
          return refuse('unusable_record');
        }
        return publicRun(run);
      });
      const last = items[limit - 1];
      let next = null;
      if (items.length > limit && last !== undefined) {
        next = Buffer.from(
          canonicalIngestionJson([
            'ingestion-runs-v1',
            control.datasetId,
            limit,
            last.startedAt,
            last.id,
          ]),
        ).toString('base64url');
      }
      return { items: items.slice(0, limit), next };
    });
  }

  return { readHealth, listRuns };
}
