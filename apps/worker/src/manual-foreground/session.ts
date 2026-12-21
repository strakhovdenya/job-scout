import { randomUUID } from 'node:crypto';
import {
  hashIngestionJson,
  rankingDecisionsSha256,
  rankingDecisionsVersion,
  type RuntimeConfig,
  type ScreeningAllowance,
  type SourcePolicy,
} from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  createSourceRankingRepository,
  foregroundSessionStore,
  probeEmulator,
  readForegroundFixtureAllowance,
  type ScreeningTarget,
  type TransactionIo,
} from '@job-scout/firestore';
import { z } from 'zod';
import {
  resolveSourceSettings,
  type SettingsFor,
} from '../ingestion/config.ts';
import type { HttpAttemptDeps } from '../ingestion/http.ts';
import {
  isVerifiedFixtureTarget,
  isVerifiedOwnerFirstTestTarget,
} from '../ingestion/run.ts';
import {
  admittedReportSize,
  projectPrivateReportFromSource,
} from '../screening/private-report.ts';
import type { DecisionsEffects } from '../screening/ranking-evaluation-contracts.ts';
import {
  cleanExpiredPrivateReports,
  publishPrivateReport,
  reconcilePrivateReport,
  type ReportPublicationEffects,
} from '../screening/private-report-publication.ts';
import { collectForeground } from './collection.ts';
import { admitOwnerActivation, bindOwnerLedger } from './owner-activation.ts';
import {
  readPrivateProfile,
  verifyPrivateDirectory,
  verifyPrivateReportFile,
} from './private-paths.ts';
import { rankForeground } from './ranking.ts';

export interface ForegroundInput {
  readonly mode: string;
  readonly sessionId: string;
  readonly datasetId: string;
  readonly target: RuntimeConfig;
  readonly settings: Omit<SettingsFor<'jobicy'>, 'policy'> & {
    readonly policy:
      | (Omit<SourcePolicy, 'ai'> & {
          readonly ai: SourcePolicy['ai'] | 'allowed';
        })
      | null;
  };
  readonly profilePath: string;
  readonly store?: {
    readonly hubUrl: string;
    readonly storageRoot: string;
    readonly checkpointPath?: string;
  };
  readonly privateRoot: string;
  readonly collectionOnly?: boolean;
  readonly limits: {
    readonly elapsedMs: number;
    readonly finalizationMs: number;
    readonly records: number;
    readonly reportEntries: number;
    readonly reportBytes: number;
    readonly requests: number;
  };
  readonly activation?: {
    readonly ownerApproval: string;
    readonly sourcePermission: string;
    readonly providerTerms: string;
    readonly dataHandling: string;
    readonly quotaContinuity: string;
    readonly credentialReference: string;
  };
}

export interface ForegroundEffects {
  readonly utcNow: () => number;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly signal: AbortSignal;
  readonly lookupSource: HttpAttemptDeps['lookup'];
  readonly dispatchSource: HttpAttemptDeps['dispatch'];
  readonly offlineTransport?: DecisionsEffects['offlineTransport'];
  readonly loadCredential: (reference: string) => Promise<string>;
  readonly readEvidence?: (reference: string) => Promise<unknown>;
  readonly inspectStore?: () => Promise<{
    readonly processId: string;
    readonly volumeId: string;
    readonly hubUrl: string;
    readonly storageRoot: string;
  }>;
  readonly screeningIo?: TransactionIo;
  readonly sendDecisions?: (request: {
    url: string;
    address: string;
    method: string;
    body: Uint8Array;
  }) => Promise<string>;
  readonly lookupDecisions?: HttpAttemptDeps['lookup'];
  readonly reportFiles?: Partial<
    Pick<
      ReportPublicationEffects,
      'writeStage' | 'commitNoReplace' | 'readPublished' | 'remove'
    >
  >;
}

export interface ForegroundResult {
  readonly outcome:
    | 'complete'
    | 'deferred'
    | 'refused'
    | 'withheld'
    | 'interrupted'
    | 'close_uncertain';
  readonly publication: 'published' | 'reconciled' | 'withheld' | 'none';
  readonly progress?: 'current' | 'unavailable';
  readonly coverage: {
    readonly observed: number;
    readonly freshAvailable: number;
    readonly freshUnavailable: number;
    readonly newlyRanked: number;
    readonly reused: number;
    readonly unranked: number;
  };
}

const limitsSchema = z.strictObject({
  elapsedMs: z.int().positive().max(1_800_000),
  finalizationMs: z.int().min(30_000),
  records: z.int().positive().max(300),
  reportEntries: z.int().positive().max(300),
  reportBytes: z
    .int()
    .min(4096)
    .max(4 * 1024 ** 2),
  requests: z.int().nonnegative().max(300),
});

function verifiedTarget(input: ForegroundInput) {
  const { target } = input;
  if (target.firestore.mode !== 'emulator') {
    return null;
  }
  const identity = {
    environment: target.environment,
    emulatorHost: target.firestore.emulatorHost,
    projectId: target.googleCloudProject,
  };
  if (
    input.mode === 'offline' &&
    identity.environment === 'test' &&
    isVerifiedFixtureTarget(identity)
  ) {
    return { mode: 'offline' as const, target: identity };
  }
  if (
    input.mode === 'owner_first_test' &&
    isVerifiedOwnerFirstTestTarget(identity)
  ) {
    return { mode: 'owner_first_test' as const, target: identity };
  }
  return null;
}

function authorizedSourceEffects(
  owner: NonNullable<Awaited<ReturnType<typeof admitOwnerActivation>>>,
  effects: ForegroundEffects,
): ForegroundEffects {
  return {
    ...effects,
    async lookupSource(hostname, signal) {
      if (!(await owner.sourcePermission())) {
        return [];
      }
      return effects.lookupSource(hostname, signal);
    },
    async dispatchSource(request) {
      const operation = new URL(request.url).pathname.endsWith('/status')
        ? 'status'
        : 'collect';
      if (!(await owner.sourcePermission(operation))) {
        throw new Error('Source permission unavailable');
      }
      return effects.dispatchSource(request);
    },
  };
}

export async function runForeground(
  input: ForegroundInput,
  effects: ForegroundEffects,
): Promise<ForegroundResult> {
  const { target, datasetId, privateRoot, profilePath, sessionId } = input;
  const coverage = {
    observed: 0,
    freshAvailable: 0,
    freshUnavailable: 0,
    newlyRanked: 0,
    reused: 0,
    unranked: 0,
  };
  const result = (
    outcome: ForegroundResult['outcome'],
    publication: ForegroundResult['publication'] = 'none',
  ): ForegroundResult => ({ outcome, publication, coverage });
  const bounds = limitsSchema.safeParse(input.limits);
  const modeTarget = verifiedTarget(input);
  const interrupted = () => effects.signal.aborted;
  if (
    modeTarget === null ||
    process.env.FIRESTORE_EMULATOR_HOST !== modeTarget.target.emulatorHost ||
    target.providerMode !== 'offline' ||
    !z.uuid().safeParse(datasetId).success ||
    !z.uuid().safeParse(sessionId).success ||
    !bounds.success ||
    bounds.data.reportEntries < bounds.data.records ||
    bounds.data.elapsedMs - bounds.data.finalizationMs <= 5_000
  ) {
    return result('refused');
  }
  const limits = bounds.data;
  const started = effects.now();
  const utc = effects.utcNow();
  if (
    !Number.isFinite(started) ||
    !Number.isSafeInteger(utc) ||
    utc <= 0 ||
    utc >= 10 ** 15
  ) {
    return result('refused');
  }
  let end = started + limits.elapsedMs;
  let workEnd = end - limits.finalizationMs;
  let profile: Awaited<ReturnType<typeof readPrivateProfile>>;
  const settings = resolveSourceSettings({
    runtime: target,
    source: 'jobicy',
    settings: {
      ...input.settings,
      policy: input.settings.policy && {
        ...input.settings.policy,
        ai: 'blocked',
      },
      budgets: {
        ...input.settings.budgets,
        maxRetainedRecords: limits.records,
      },
    },
    now: new Date(utc).toISOString(),
  });
  if (settings.kind !== 'fixture_ready' || settings.snapshot.policy === null) {
    return result('refused');
  }
  let owner: Awaited<ReturnType<typeof admitOwnerActivation>> = null;
  try {
    if (!(await verifyPrivateDirectory(privateRoot))) {
      return result('refused');
    }
    profile = await readPrivateProfile(profilePath);
    if (interrupted() || effects.now() >= workEnd - 5_000) {
      return result('refused');
    }
    await probeEmulator(assertLocalEmulatorTarget(target));
    if (modeTarget.mode === 'owner_first_test') {
      if (input.store?.checkpointPath !== undefined) {
        return { ...result('withheld', 'withheld'), progress: 'unavailable' };
      }
      owner = await admitOwnerActivation(input, effects, end);
      if (!owner || (!input.collectionOnly && !owner.aiAuthority)) {
        return result('refused');
      }
    }
  } catch {
    return result('refused');
  }

  const db = createFirestore(target);
  const ownership = foregroundSessionStore(db, {
    datasetId,
    sessionId,
    token: randomUUID(),
    binding: hashIngestionJson([
      target.googleCloudProject,
      owner?.store.volumeId ?? null,
      privateRoot,
      profile,
      settings.snapshot,
      limits,
      input.collectionOnly ?? false,
    ]),
    elapsedMs: limits.elapsedMs,
    utcNow: effects.utcNow,
    monotonicNow: effects.now,
  });
  const screeningTarget: ScreeningTarget = {
    role: owner ? 'owner_first_test' : 'fixtures',
    config: target,
    datasetId,
    store: {
      processId: owner
        ? hashIngestionJson([owner.store.volumeId, owner.store.storageRoot])
        : 'source-ranking-fixture',
      volumeId: owner?.store.volumeId ?? 'source-ranking-fixture',
      hubUrl: owner?.store.hubUrl ?? 'http://127.0.0.1:4400',
      continuity: 'current',
    },
    committedJobicyStatus: {
      policyRevision: settings.policyRevision,
      policyFingerprint: hashIngestionJson([
        'ingestion-policy-v1',
        'jobicy',
        settings.policyRevision,
        settings.snapshot.policy,
      ]),
      validUntilMs: Date.parse(settings.snapshot.policy.validUntil),
    },
  };
  const controls = {
    now: effects.now,
    utcNow: effects.utcNow,
    signal: effects.signal,
    ...(effects.screeningIo ? { io: effects.screeningIo } : {}),
  };
  let acquired = false;
  let screening: ReturnType<typeof createScreeningRepository> | undefined;
  try {
    const active = await ownership.acquire();
    if (active === null) {
      return result('refused');
    }
    acquired = true;
    end -= active.durationMs;
    workEnd = end - limits.finalizationMs;
    if (
      !(await cleanExpiredPrivateReports(
        {
          root: privateRoot,
          now: effects.utcNow,
          maxCount: 8,
          open: () => !effects.signal.aborted && effects.now() < workEnd,
        },
        {
          ...effects.reportFiles,
          verifyRoot: verifyPrivateDirectory,
          verifyFile: verifyPrivateReportFile,
        },
      ))
    ) {
      return result('withheld', 'withheld');
    }
    if (active.snapshot) {
      if (owner && !(await owner.sourcePermission('display'))) {
        return result('withheld', 'withheld');
      }
      const reconciliation = await reconcilePrivateReport(
        {
          root: privateRoot,
          createdAtMs: active.createdAtMs,
          sessionId,
          expected: active.snapshot,
          now: effects.utcNow(),
        },
        {
          ...effects.reportFiles,
          verifyRoot: verifyPrivateDirectory,
          verifyFile: verifyPrivateReportFile,
        },
      );
      if (reconciliation === 'withheld') {
        return result('withheld', 'withheld');
      }
      if (reconciliation === 'reconciled') {
        return result('complete', 'reconciled');
      }
    }
    const source = createSourceRankingRepository(screeningTarget, controls, db);
    const collected = await collectForeground(
      db,
      {
        ...modeTarget,
        datasetId,
        settings,
        signal: effects.signal,
        deadlineMs: workEnd,
        recordLimit: limits.records,
        cleanDerivatives: (request) => source.cleanDerivatives(request),
      },
      owner ? authorizedSourceEffects(owner, effects) : effects,
    );
    if (interrupted()) {
      return result('interrupted');
    }
    if (effects.now() >= workEnd) {
      return result('deferred');
    }
    if (collected.kind !== 'completed') {
      return result('withheld', 'withheld');
    }
    const sourceRun = collected.run.sources[0];
    coverage.observed = Math.max(
      0,
      (sourceRun?.validatedFeedObservations ?? 0) -
        (sourceRun?.repeatItems ?? 0),
    );
    if (sourceRun?.stopCodes.includes('cleanup_pending')) {
      return result('withheld', 'withheld');
    }
    const access = {
      limit: limits.records,
      deadlineMs: end,
      remaining: { reads: 25_000, writes: 6_000, deletes: 3_000 },
    };
    const initial = await source.readPrivateReportView(access);
    if (initial.kind !== 'complete') {
      return result('withheld', 'withheld');
    }
    if (
      admittedReportSize(initial, {
        profile,
        runId: sessionId,
        createdAtMs: active.createdAtMs,
      }) > limits.reportBytes
    ) {
      return result('withheld', 'withheld');
    }
    coverage.freshAvailable = initial.candidates.filter(
      ({ display }) => display === 'permitted',
    ).length;
    coverage.freshUnavailable = initial.candidates.filter(
      ({ authority }) => authority?.state === 'unavailable',
    ).length;

    let remaining = access.remaining;
    const ownerAuthorization = owner;
    let meterBinding = ownerAuthorization?.meterBinding;
    let sessionCommands = Array.from(
      { length: active.commandCount },
      (_, index) => ownership.commandId(index),
    );
    if (!input.collectionOnly && limits.requests > 0) {
      const fixtureTransport = effects.offlineTransport;
      const ownerTransport = effects.lookupDecisions;
      const fixtureQuota =
        !ownerAuthorization && fixtureTransport
          ? await readForegroundFixtureAllowance(db, screeningTarget)
          : null;
      const ownerQuota = ownerAuthorization?.aiAuthority;
      let allowance: ScreeningAllowance | undefined = fixtureQuota?.allowance;
      let beforeCredential: (() => Promise<boolean>) | undefined;
      if (ownerAuthorization && ownerQuota && ownerTransport) {
        screening = createScreeningRepository(screeningTarget, controls);
        const opening = ownerQuota.allowance;
        const current = await screening.readAllowance(opening.scopeId);
        const ledgerBinding = hashIngestionJson([
          datasetId,
          ownerAuthorization.store.volumeId,
          ownerAuthorization.store.storageRoot,
          ownerAuthorization.meterBinding,
          opening.scopeId,
          opening.generation,
        ]);
        const lineage = await bindOwnerLedger(
          profilePath,
          ledgerBinding,
          opening,
          current,
        );
        if (
          !lineage ||
          (current && current.generation !== opening.generation)
        ) {
          return { ...result('withheld', 'withheld'), progress: 'unavailable' };
        }
        if (lineage.state === 'opening') {
          const recovery = await screening.recoverAllowance({
            schemaVersion: rankingDecisionsVersion,
            allowance: opening,
            meterBinding: ownerAuthorization.meterBinding,
            operationId: randomUUID(),
            verify: () => ownerAuthorization.verifyAi(),
          });
          if (recovery.kind !== 'confirmed') {
            return {
              ...result('withheld', 'withheld'),
              progress: 'unavailable',
            };
          }
        }
        const ownerScreening = screening;
        beforeCredential = async () => {
          const currentAllowance = await ownerScreening.readAllowance(
            opening.scopeId,
          );
          return (
            currentAllowance !== null &&
            (await lineage.recordReservation(currentAllowance))
          );
        };
        allowance = current ?? opening;
      }
      meterBinding ??= fixtureQuota?.meterBinding;
      if (allowance && meterBinding && !active.snapshot) {
        screening ??= createScreeningRepository(screeningTarget, controls);
        const ownerSend = effects.sendDecisions;
        const sendEffect = ownerSend ? { send: ownerSend } : {};
        const live =
          ownerAuthorization && ownerTransport
            ? {
                liveTransport: {
                  async resolve(hostname: string, signal: AbortSignal) {
                    if (!(await ownerAuthorization.verifyAi())) {
                      throw new Error('Decisions authority unavailable');
                    }
                    const addresses = await ownerTransport(hostname, signal);
                    if (addresses.length !== 1 || !addresses[0]) {
                      throw new Error('Decisions address unavailable');
                    }
                    return addresses[0];
                  },
                  ...sendEffect,
                },
              }
            : null;
        const transport = live ?? { offlineTransport: fixtureTransport };
        const ranked = await rankForeground(
          {
            datasetId,
            profile,
            records: limits.records,
            requests: limits.requests,
            collectionDeferred: sourceRun?.collectionOutcome === 'deferred',
            workEnd,
            allowance,
            meterBinding,
            remaining,
            validFromMs: ownerQuota?.validFromMs ?? 0,
            expiresAtMs: ownerQuota?.expiresAtMs ?? Infinity,
            prepareCommand: () =>
              ownership.prepareNextCommand(screeningTarget, limits.requests),
            existingRankIds: new Set(
              initial.candidates
                .filter(({ hadAcceptedRank }) => hadAcceptedRank)
                .map(({ vacancy }) => vacancy.identity.recordId),
            ),
          },
          {
            ...controls,
            ...transport,
            source,
            screening,
            ...(ownerAuthorization
              ? { verifyCapability: () => ownerAuthorization.verifyAi() }
              : {}),
            async loadCredential() {
              if (!ownerAuthorization) {
                return effects.loadCredential('fixture-decisions');
              }
              if (!(await beforeCredential?.())) {
                return '';
              }
              return ownerAuthorization.loadCredential();
            },
            wait: effects.wait,
          },
        );
        if (ranked.closeUnconfirmed) {
          return result('close_uncertain');
        }
        if (interrupted()) {
          return result('interrupted');
        }
        coverage.newlyRanked = ranked.ranked.filter(
          ({ reused }) => !reused,
        ).length;
        coverage.reused = ranked.ranked.filter(({ reused }) => reused).length;
        remaining = ranked.remaining;
        sessionCommands = [...sessionCommands, ...ranked.commands];
      }
    }
    coverage.unranked = Math.max(
      0,
      coverage.freshAvailable - coverage.newlyRanked - coverage.reused,
    );
    const projection = await projectPrivateReportFromSource(
      {
        ...access,
        remaining,
        profile,
        runId: sessionId,
        createdAtMs: active.createdAtMs,
        sessionCommands,
        useInventoryHint: true,
        ...(owner ? { advisory: true } : {}),
        ...(meterBinding ? { meterBinding } : {}),
      },
      source,
    );
    if (
      projection.kind !== 'complete' ||
      projection.byteLength > limits.reportBytes ||
      effects.now() >= end
    ) {
      return result('withheld', 'withheld');
    }
    const snapshot = {
      digest: rankingDecisionsSha256(projection.markdown),
      bytes: projection.byteLength,
    };
    if (!(await ownership.recordSnapshot(snapshot))) {
      return result('withheld', 'withheld');
    }
    const report = await publishPrivateReport(
      {
        root: privateRoot,
        sessionId,
        createdAtMs: active.createdAtMs,
        projection,
        limits: { maxCount: 8, maxBytes: limits.reportBytes },
      },
      {
        ...effects.reportFiles,
        now: effects.utcNow,
        verifyRoot: verifyPrivateDirectory,
        verifyFile: verifyPrivateReportFile,
        async verifyCurrent() {
          if (!(await ownership.isCurrent())) {
            return { kind: 'unverified' };
          }
          if (owner && !(await owner.sourcePermission('display'))) {
            return { kind: 'unverified' };
          }
          const view = await source.readPrivateReportView({
            ...access,
            remaining,
          });
          if (
            view.kind !== 'complete' ||
            effects.signal.aborted ||
            effects.now() >= end
          ) {
            return { kind: 'unverified' };
          }
          return {
            kind: 'verified',
            generation: view.generation,
            cleanupConfirmed: true,
            purgeSessions: [],
          };
        },
      },
    );
    if (report.kind !== 'published') {
      return result('withheld', 'withheld');
    }
    return result(
      coverage.unranked > 0 && !input.collectionOnly ? 'deferred' : 'complete',
      active.snapshot ? 'reconciled' : 'published',
    );
  } catch {
    return result(interrupted() ? 'interrupted' : 'withheld', 'withheld');
  } finally {
    try {
      if (acquired) {
        await ownership.release();
      }
    } finally {
      await Promise.all([db.terminate(), screening?.dispose()]);
    }
  }
}
