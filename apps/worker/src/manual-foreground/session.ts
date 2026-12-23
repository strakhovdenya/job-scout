import { randomUUID } from 'node:crypto';
import {
  hashIngestionJson,
  rankingDecisionsInputLimit,
  rankingDecisionsSha256,
  rankingDecisionsVersion,
  screeningLimits,
  type ScreeningAllowance,
} from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  createDirectRankStoreForTarget,
  createFirestore,
  createScreeningRepository,
  createSourceRankingRepository,
  foregroundSessionStore,
  probeEmulator,
  readForegroundFixtureAllowance,
  type ScreeningTarget,
} from '@job-scout/firestore';
import { z } from 'zod';
import { resolveSourceSettings } from '../ingestion/config.ts';
import {
  isVerifiedFixtureTarget,
  isVerifiedOwnerFirstTestTarget,
} from '../ingestion/run.ts';
import { deduplicateByVacancy } from '../screening/deduplication.ts';
import { runDirectRanking } from '../screening/direct-ranking.ts';
import { loadScreeningRuntimeSettings } from '../screening/runtime-settings.ts';
import {
  admittedReportSize,
  projectPrivateReportFromSource,
} from '../screening/private-report.ts';
import {
  cleanExpiredPrivateReports,
  publishPrivateReport,
  reconcilePrivateReport,
} from '../screening/private-report-publication.ts';
import { collectForeground } from './collection.ts';
import { admitOwnerActivation, bindOwnerLedger } from './owner-activation.ts';
import {
  readPrivateProfile,
  verifyPrivateDirectory,
  verifyPrivateReportFile,
} from './private-paths.ts';
import { rankForeground } from './ranking.ts';

import type {
  ForegroundDiagnostics,
  ForegroundInput,
  ForegroundEffects,
  ForegroundResult,
} from './contracts.ts';

export type {
  ForegroundDiagnostics,
  ForegroundDiagnosticReasonCode,
  ForegroundInput,
  ForegroundEffects,
  ForegroundResult,
} from './contracts.ts';

const limitsSchema = z.strictObject({
  elapsedMs: z.int().positive().max(screeningLimits.commandMs),
  finalizationMs: z.int().min(screeningLimits.finalizationMs),
  records: z.int().positive().max(screeningLimits.maxRecords),
  reportEntries: z.int().positive().max(screeningLimits.maxRecords),
  reportBytes: z.int().min(4096).max(screeningLimits.maxReportBytes),
  requests: z.int().nonnegative().max(screeningLimits.maxRequests),
  maxConcurrency: z.int().min(1).max(screeningLimits.maxConcurrency).optional(),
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
    diagnostics?: ForegroundDiagnostics,
  ): ForegroundResult => ({
    outcome,
    publication,
    coverage,
    ...(diagnostics ? { diagnostics } : {}),
  });
  const bounds = limitsSchema.safeParse(input.limits);
  const modeTarget = verifiedTarget(input);
  const interrupted = () => effects.signal.aborted;
  if (modeTarget === null || target.providerMode !== 'offline') {
    return result('refused', 'none', { reasonCode: 'unsafe_input' });
  }
  if (
    !z.uuid().safeParse(datasetId).success ||
    !z.uuid().safeParse(sessionId).success ||
    !bounds.success ||
    bounds.data.reportEntries < bounds.data.records
  ) {
    return result('refused', 'none', { reasonCode: 'invalid_config' });
  }
  if (bounds.data.elapsedMs - bounds.data.finalizationMs <= 5_000) {
    return result('refused', 'none', {
      reasonCode: 'command_deadline_exceeded',
      elapsedMs: bounds.data.elapsedMs,
      deadlineMs: bounds.data.finalizationMs,
    });
  }
  if (process.env.FIRESTORE_EMULATOR_HOST !== modeTarget.target.emulatorHost) {
    return result('refused', 'none', { reasonCode: 'unsafe_input' });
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
    return result('refused', 'none', { reasonCode: 'invalid_config' });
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
    return result('refused', 'none', { reasonCode: 'invalid_config' });
  }
  const himalayasResolved = input.himalayasSettings
    ? resolveSourceSettings({
        runtime: target,
        source: 'himalayas',
        settings: {
          ...input.himalayasSettings,
          policy: input.himalayasSettings.policy && {
            ...input.himalayasSettings.policy,
            ai: 'blocked',
          },
          budgets: {
            ...input.himalayasSettings.budgets,
            maxRetainedRecords: limits.records,
          },
        },
        now: new Date(utc).toISOString(),
      })
    : null;
  let owner: Awaited<ReturnType<typeof admitOwnerActivation>> = null;
  try {
    if (!(await verifyPrivateDirectory(privateRoot))) {
      return result('refused', 'none', { reasonCode: 'unsafe_input' });
    }
    profile = await readPrivateProfile(profilePath);
    if (interrupted() || effects.now() >= workEnd - 5_000) {
      return result('refused', 'none', {
        reasonCode: 'command_deadline_exceeded',
        elapsedMs: Math.max(0, effects.now() - started),
        deadlineMs: Math.max(0, workEnd - started),
      });
    }
    await probeEmulator(assertLocalEmulatorTarget(target));
    if (modeTarget.mode === 'owner_first_test') {
      if (input.store?.checkpointPath !== undefined) {
        return {
          ...result('withheld', 'withheld', { reasonCode: 'ledger_mismatch' }),
          progress: 'unavailable',
        };
      }
      owner = await admitOwnerActivation(input, effects, end);
      if (!owner || (!input.collectionOnly && !owner.aiAuthority)) {
        return result('refused', 'none', { reasonCode: 'unsafe_input' });
      }
    }
  } catch {
    return result('refused', 'none', { reasonCode: 'unsafe_input' });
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
      return result('refused', 'none', { reasonCode: 'unsafe_input' });
    }
    acquired = true;
    end -= active.durationMs;
    workEnd = end - limits.finalizationMs;
    if (
      !(await cleanExpiredPrivateReports(
        {
          root: privateRoot,
          now: effects.utcNow,
          maxCount: screeningLimits.reportMaxCount,
          open: () => !effects.signal.aborted && effects.now() < workEnd,
        },
        {
          ...effects.reportFiles,
          verifyRoot: verifyPrivateDirectory,
          verifyFile: verifyPrivateReportFile,
        },
      ))
    ) {
      return result('withheld', 'withheld', {
        reasonCode: 'cleanup_unverified',
      });
    }
    const source = createSourceRankingRepository(screeningTarget, controls, db);
    const access = {
      limit: limits.records,
      deadlineMs: end,
      remaining: { ...screeningLimits.storageBudget },
    };
    const preflight = { ...access, deadlineMs: workEnd - 5_000 };
    const reportIdentity = {
      profile,
      runId: sessionId,
      createdAtMs: active.createdAtMs,
    };
    if (active.snapshot) {
      if (owner && !(await owner.sourcePermission('display'))) {
        return result('withheld', 'withheld', { reasonCode: 'unsafe_input' });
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
        return result('withheld', 'withheld', {
          reasonCode: 'cleanup_unverified',
        });
      }
      if (reconciliation === 'reconciled') {
        const authority = await source.readPrivateReportView({
          ...preflight,
          purpose: 'reconciliation',
        });
        if (authority.kind !== 'complete') {
          return result('withheld', 'withheld', {
            reasonCode: 'cleanup_unverified',
          });
        }
        return result('complete', 'reconciled');
      }
    }
    const retained = await source.readPrivateReportView({
      ...preflight,
      purpose: 'admission',
    });
    if (retained.kind !== 'complete') {
      return result('refused', 'none', {
        reasonCode: 'storage_budget_exhausted',
        storageLimit: access.remaining.reads,
      });
    }
    const retainedSize = admittedReportSize(retained, reportIdentity);
    if (retainedSize > limits.reportBytes) {
      return result('refused', 'none', {
        reasonCode: 'report_capacity_exceeded',
        storageUsed: retainedSize,
        storageLimit: limits.reportBytes,
      });
    }
    if (interrupted() || effects.now() >= preflight.deadlineMs) {
      return result('refused', 'none', {
        reasonCode: 'command_deadline_exceeded',
        elapsedMs: Math.max(0, effects.now() - started),
        deadlineMs: Math.max(0, preflight.deadlineMs - started),
      });
    }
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
      return result('interrupted', 'none', {
        reasonCode: 'command_deadline_exceeded',
        elapsedMs: Math.max(0, effects.now() - started),
        deadlineMs: Math.max(0, workEnd - started),
      });
    }
    if (effects.now() >= workEnd) {
      return result('deferred', 'none', {
        reasonCode: 'command_deadline_exceeded',
        elapsedMs: Math.max(0, effects.now() - started),
        deadlineMs: Math.max(0, workEnd - started),
      });
    }
    if (collected.kind !== 'completed') {
      return result('withheld', 'withheld', {
        reasonCode: 'cleanup_unverified',
      });
    }
    const sourceRun = collected.run.sources[0];
    coverage.observed = Math.max(
      0,
      (sourceRun?.validatedFeedObservations ?? 0) -
        (sourceRun?.repeatItems ?? 0),
    );
    if (sourceRun?.stopCodes.includes('cleanup_pending')) {
      return result('withheld', 'withheld', {
        reasonCode: 'cleanup_unverified',
      });
    }
    if (
      himalayasResolved?.kind === 'fixture_ready' &&
      !interrupted() &&
      effects.now() < workEnd
    ) {
      const himalayasCollected = await collectForeground(
        db,
        {
          ...modeTarget,
          datasetId,
          settings: himalayasResolved,
          signal: effects.signal,
          deadlineMs: workEnd,
          recordLimit: limits.records,
          cleanDerivatives: (request) => source.cleanDerivatives(request),
        },
        owner ? authorizedSourceEffects(owner, effects) : effects,
      );
      if (himalayasCollected.kind === 'completed') {
        const hRun = himalayasCollected.run.sources[0];
        coverage.observed += Math.max(
          0,
          (hRun?.validatedFeedObservations ?? 0) - (hRun?.repeatItems ?? 0),
        );
        if (process.env.JOBSCOUT_TRACE === '1') {
          console.error(
            `[trace ${new Date().toISOString()}] himalayas.collected outcome=${hRun?.collectionOutcome ?? 'unknown'} obs=${hRun?.validatedFeedObservations ?? 0} new=${hRun?.newRecords ?? 0} stops=${hRun?.stopCodes.join(',') ?? ''}`,
          );
        }
      } else if (process.env.JOBSCOUT_TRACE === '1') {
        console.error(
          `[trace ${new Date().toISOString()}] himalayas.failed kind=${himalayasCollected.kind} reason=${himalayasCollected.reason}`,
        );
      }
    }
    const initial = await source.readPrivateReportView(access);
    if (initial.kind !== 'complete') {
      return result('withheld', 'withheld', {
        reasonCode: 'storage_budget_exhausted',
        storageLimit: access.remaining.reads,
      });
    }
    const initialSize = admittedReportSize(initial, reportIdentity);
    if (initialSize > limits.reportBytes) {
      return result('withheld', 'withheld', {
        reasonCode: 'report_capacity_exceeded',
        storageUsed: initialSize,
        storageLimit: limits.reportBytes,
      });
    }
    coverage.freshAvailable = initial.candidates.filter(
      ({ display }) => display === 'permitted',
    ).length;
    coverage.freshUnavailable = initial.candidates.filter(
      ({ authority }) => authority?.state === 'unavailable',
    ).length;

    let directQuotaDeferred = false;
    let directAllPermanentUnranked = false;
    let remaining: { reads: number; writes: number; deletes: number } =
      access.remaining;
    const ownerAuthorization = owner;
    let meterBinding = ownerAuthorization?.meterBinding;
    let sessionCommands = Array.from(
      { length: active.commandCount },
      (_, index) => ownership.commandId(index),
    );
    const useDirectRanking = loadScreeningRuntimeSettings(
      process.env,
    ).directRanking;
    if (
      useDirectRanking &&
      !input.collectionOnly &&
      limits.requests > 0 &&
      ownerAuthorization &&
      effects.lookupDecisions &&
      meterBinding &&
      !active.snapshot
    ) {
      const ownerTransport = effects.lookupDecisions;
      const ownerSend = effects.sendDecisions;
      const sendEffect = ownerSend ? { send: ownerSend } : {};
      const directStore = createDirectRankStoreForTarget(db, screeningTarget);
      const deduplicated = deduplicateByVacancy(initial.candidates);
      const direct = await runDirectRanking(
        {
          datasetId,
          scopeId:
            ownerAuthorization.aiAuthority?.allowance.scopeId ??
            'direct-' + datasetId,
          profile,
          candidates: deduplicated.items,
          meterBinding,
          modelProfile: {
            model: meterBinding.model,
            maxInputTokens: rankingDecisionsInputLimit,
            maxCompletionTokens: 0,
          },
          dailyRequestLimit: limits.requests,
          deadlineMs: workEnd,
          ...(limits.maxConcurrency === undefined
            ? {}
            : { runtimeSettings: { maxConcurrency: limits.maxConcurrency } }),
        },
        {
          store: directStore,
          now: controls.now,
          utcNow: controls.utcNow,
          signal: controls.signal,
          wait: effects.wait,
          verifyCapability: () => ownerAuthorization.verifyAi(),
          loadCredential: () => ownerAuthorization.loadCredential(),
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
        },
      );
      if (direct.locked) {
        return result('deferred', 'none', {
          reasonCode: 'quota_cooldown',
        });
      }
      if (direct.interrupted || interrupted()) {
        return result('interrupted', 'none', {
          reasonCode: 'command_deadline_exceeded',
          elapsedMs: Math.max(0, effects.now() - started),
          deadlineMs: Math.max(0, workEnd - started),
        });
      }
      coverage.newlyRanked = direct.ranked.filter(
        ({ reused }) => !reused,
      ).length;
      coverage.reused = direct.ranked.filter(({ reused }) => reused).length;
      directQuotaDeferred = direct.unranked.some(
        ({ reason }) =>
          reason === 'quota_cooldown' || reason === 'command_deadline_exceeded',
      );
      directAllPermanentUnranked =
        direct.unranked.length > 0 && !directQuotaDeferred;
      if (process.env.JOBSCOUT_TRACE === '1' && direct.unranked.length > 0) {
        const counts = new Map<string, number>();
        for (const item of direct.unranked) {
          counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
        }
        const summary = [...counts.entries()]
          .map(([reason, count]) => `${reason}=${count}`)
          .join(',');
        console.error(
          `[trace ${new Date().toISOString()}] direct.unranked ${summary}`,
        );
      }
    } else if (!input.collectionOnly && limits.requests > 0) {
      const fixtureTransport = effects.offlineTransport;
      const ownerTransport = effects.lookupDecisions;
      const fixtureQuota =
        !ownerAuthorization && fixtureTransport
          ? await readForegroundFixtureAllowance(db, screeningTarget)
          : null;
      const ownerQuota = ownerAuthorization?.aiAuthority;
      let allowance: ScreeningAllowance | undefined = fixtureQuota?.allowance;
      let beforeCredential: (() => Promise<boolean>) | undefined;
      let reconcileLedger: (() => Promise<void>) | undefined;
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
        const mismatch: {
          ledgerRemaining?: number;
          quotaRemaining?: number;
        } = {};
        const lineage = await bindOwnerLedger(
          profilePath,
          ledgerBinding,
          opening,
          current,
          (detail) => {
            Object.assign(mismatch, detail);
          },
        );
        if (
          !lineage ||
          (current && current.generation !== opening.generation)
        ) {
          return {
            ...result('withheld', 'withheld', {
              reasonCode: 'ledger_mismatch',
              ...mismatch,
            }),
            progress: 'unavailable',
          };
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
              ...result('withheld', 'withheld', {
                reasonCode: 'ledger_mismatch',
              }),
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
        reconcileLedger = async () => {
          const currentAllowance = await ownerScreening.readAllowance(
            opening.scopeId,
          );
          if (currentAllowance !== null) {
            await lineage.reconcileAbortedReservation(currentAllowance);
          }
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
            ...(limits.maxConcurrency === undefined
              ? {}
              : { maxConcurrency: limits.maxConcurrency }),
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
              const credential = await ownerAuthorization.loadCredential();
              if (!credential) {
                return '';
              }
              if (!(await beforeCredential?.())) {
                return '';
              }
              return credential;
            },
            wait: effects.wait,
          },
        );
        if (!ranked.closeUnconfirmed && reconcileLedger) {
          await reconcileLedger();
        }
        if (ranked.closeUnconfirmed) {
          return result('close_uncertain', 'none', {
            reasonCode: 'cleanup_unverified',
          });
        }
        if (interrupted()) {
          return result('interrupted', 'none', {
            reasonCode: 'command_deadline_exceeded',
            elapsedMs: Math.max(0, effects.now() - started),
            deadlineMs: Math.max(0, workEnd - started),
          });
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
        useInventoryHint: !useDirectRanking,
        ...(owner ? { advisory: true } : {}),
        ...(meterBinding ? { meterBinding } : {}),
      },
      source,
    );
    if (projection.kind !== 'complete') {
      return result('withheld', 'withheld', {
        reasonCode: 'storage_budget_exhausted',
        storageUsed: Math.max(0, access.remaining.reads - remaining.reads),
        storageLimit: access.remaining.reads,
      });
    }
    if (projection.byteLength > limits.reportBytes) {
      return result('withheld', 'withheld', {
        reasonCode: 'report_capacity_exceeded',
        storageUsed: projection.byteLength,
        storageLimit: limits.reportBytes,
      });
    }
    if (effects.now() >= end) {
      return result('withheld', 'withheld', {
        reasonCode: 'command_deadline_exceeded',
        elapsedMs: Math.max(0, effects.now() - started),
        deadlineMs: Math.max(0, end - started),
      });
    }
    const snapshot = {
      digest: rankingDecisionsSha256(projection.markdown),
      bytes: projection.byteLength,
    };
    if (!(await ownership.recordSnapshot(snapshot))) {
      return result('withheld', 'withheld', {
        reasonCode: 'cleanup_unverified',
      });
    }
    const report = await publishPrivateReport(
      {
        root: privateRoot,
        sessionId,
        createdAtMs: active.createdAtMs,
        projection,
        limits: {
          maxCount: screeningLimits.reportMaxCount,
          maxBytes: limits.reportBytes,
        },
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
      return result('withheld', 'withheld', {
        reasonCode: 'cleanup_unverified',
      });
    }
    const isDeferred =
      coverage.unranked > 0 &&
      !input.collectionOnly &&
      !directAllPermanentUnranked;
    let deferredDiagnostics: ForegroundDiagnostics | undefined;
    if (isDeferred) {
      const storageUsed = Math.max(0, access.remaining.reads - remaining.reads);
      const storageLimit = access.remaining.reads;
      const elapsedMs = Math.max(0, effects.now() - started);
      const deadlineMs = Math.max(0, workEnd - started);
      if (effects.now() >= workEnd) {
        deferredDiagnostics = {
          reasonCode: 'command_deadline_exceeded',
          elapsedMs,
          deadlineMs,
        };
      } else if (
        remaining.reads <= 0 ||
        remaining.writes <= 0 ||
        remaining.deletes <= 0
      ) {
        deferredDiagnostics = {
          reasonCode: 'storage_budget_exhausted',
          storageUsed,
          storageLimit,
        };
      } else {
        deferredDiagnostics = {
          reasonCode: 'quota_cooldown',
          storageUsed,
          storageLimit,
          elapsedMs,
          deadlineMs,
        };
      }
    }
    return result(
      isDeferred ? 'deferred' : 'complete',
      active.snapshot ? 'reconciled' : 'published',
      deferredDiagnostics,
    );
  } catch (error) {
    if (
      process.env.JOBSCOUT_TRACE === '1' ||
      process.env.JOBSCOUT_TRACE === 'true'
    ) {
      process.stderr.write(
        '[trace ' +
          new Date().toISOString() +
          '] session:error ' +
          (error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)) +
          '\n',
      );
    }
    return result(interrupted() ? 'interrupted' : 'withheld', 'withheld', {
      reasonCode: interrupted()
        ? 'command_deadline_exceeded'
        : 'cleanup_unverified',
      elapsedMs: Math.max(0, effects.now() - started),
      deadlineMs: Math.max(0, end - started),
    });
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
