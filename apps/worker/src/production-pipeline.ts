import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { LiveDecisionsTransport } from '@job-scout/agent';
import {
  rankingDecisionsAuthority,
  rankingDecisionsEndpoint,
  rankingDecisionsInputLimit,
  rankingDecisionsModel,
  workerJobConfigSchema,
  workerRunSummarySchema,
  type RankingDecisionsMeterBinding,
  type RuntimeConfig,
  type SourceKey,
  type WorkerJobConfig,
  type WorkerJobEnv,
  type WorkerRunStatus,
  type WorkerRunSummary,
} from '@job-scout/core';
import {
  createDirectRankStore,
  createFirestore,
  createIngestionCommand,
  createIngestionRepository,
  listActiveDatasetCandidates,
  readWorkerJobConfig,
  saveWorkerRunSummary,
  type DirectRankStore,
  type SourceRankingCandidate,
} from '@job-scout/firestore';
import {
  resolveSourceSettings,
  type EffectiveSourceSettings,
} from './ingestion/config.ts';
import { createHttpAttempt } from './ingestion/http.ts';
import { createNodeHttpsDispatch } from './ingestion/node-https-dispatch.ts';
import {
  runIngestionPass,
  type VerifiedProductionTarget,
} from './ingestion/run.ts';
import type { Logger } from './logger.ts';
import { deduplicateByVacancy } from './screening/deduplication.ts';
import { prefilterCandidates } from './screening/prefilter.ts';
import {
  runDirectRanking,
  type DirectRankingEffects,
  type DirectRankingResult,
} from './screening/direct-ranking.ts';
import type { ScreeningRuntimeSettings } from './screening/runtime-settings.ts';

export const PRODUCTION_OPERATION = 'worker.production';

const SOURCE_ORDER: readonly SourceKey[] = [
  'jobicy',
  'himalayas',
  'greenhouse',
];
const DEFAULT_INGESTION_SLICE_MS = 420_000;

export interface ProductionSourceIngestionInput {
  readonly source: SourceKey;
  readonly datasetId: string;
  readonly settings: Extract<
    EffectiveSourceSettings,
    { kind: 'fixture_ready' }
  >;
  readonly target: VerifiedProductionTarget;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
}

export interface ProductionSourceIngestionResult {
  readonly kind: 'completed' | 'refused' | 'uncertain';
  readonly exitCode: 0 | 1 | 2 | 130 | 143;
  readonly fetchedCount: number;
}

export interface ProductionEndpointTransport {
  readonly endpoint: string;
  readonly caPem?: string;
  readonly lookup?: (
    hostname: string,
    signal?: AbortSignal,
  ) => Promise<readonly { readonly address: string; readonly family: 4 | 6 }[]>;
}

export type ProductionLiveTransport =
  LiveDecisionsTransport | ProductionEndpointTransport;

export interface ProductionPipelineSeams {
  readonly readWorkerJobConfig: (
    docId: string,
  ) => Promise<WorkerJobConfig | null>;
  readonly runSourceIngestion: (
    input: ProductionSourceIngestionInput,
  ) => Promise<ProductionSourceIngestionResult>;
  readonly listActiveDatasetCandidates: (
    datasetId: string,
  ) => Promise<readonly SourceRankingCandidate[]>;
  readonly directRankStore: DirectRankStore;
  readonly liveTransport?: ProductionLiveTransport;
  readonly saveWorkerRunSummary: (summary: WorkerRunSummary) => Promise<void>;
  readonly terminate: () => Promise<void>;
}

export interface ProductionPipelineInput {
  readonly config: RuntimeConfig;
  readonly workerEnv: WorkerJobEnv;
  readonly screeningRuntime: ScreeningRuntimeSettings;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly utcNow: () => number;
  readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly createRunId: () => string;
  readonly seams: ProductionPipelineSeams;
}

const MAX_DECISIONS_REPLY_BYTES = 64 * 1024;
const CUSTOM_SEND_PLACEHOLDER_IPV4 = '8.8.8.8';

function isEndpointTransport(
  transport: ProductionLiveTransport,
): transport is ProductionEndpointTransport {
  return 'endpoint' in transport;
}

async function resolvePublicIpv4(
  hostname: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const records = await dnsLookup(hostname, { all: true, family: 4 });
  const first = records[0];
  if (first === undefined) {
    throw new Error(`No IPv4 address resolved for ${hostname}`);
  }
  return first.address;
}

function sendToCustomEndpoint(
  endpointUrl: URL,
  address: string,
  family: 4 | 6,
  caPem: string | undefined,
  geminiApiKey: string,
  body: Uint8Array,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const port = endpointUrl.port.length > 0 ? Number(endpointUrl.port) : 443;
    const req = httpsRequest(
      {
        hostname: address,
        port,
        family,
        servername: rankingDecisionsAuthority,
        path: `${endpointUrl.pathname}${endpointUrl.search}`,
        method: 'POST',
        headers: {
          host: rankingDecisionsAuthority,
          'content-type': 'application/json',
          'content-length': String(body.byteLength),
          'x-goog-api-key': geminiApiKey,
          'accept-encoding': 'identity',
          connection: 'close',
        },
        agent: false,
        ...(caPem === undefined ? {} : { ca: caPem }),
        rejectUnauthorized: true,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_DECISIONS_REPLY_BYTES) {
            res.destroy(new Error('Decisions reply exceeded byte limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.once('end', () => {
          if (res.statusCode !== 200) {
            reject(
              new Error(
                `Decisions endpoint returned HTTP ${String(res.statusCode ?? 0)}`,
              ),
            );
            return;
          }
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        res.once('error', reject);
      },
    );
    req.once('error', reject);
    req.end(body);
  });
}

function buildDirectRankingTransport(
  transport: ProductionLiveTransport | undefined,
  geminiApiKey: string,
  signal: AbortSignal,
): Pick<DirectRankingEffects, 'liveTransport'> {
  if (transport === undefined) {
    return {
      liveTransport: {
        resolve: resolvePublicIpv4,
      },
    };
  }
  if (!isEndpointTransport(transport)) {
    return { liveTransport: transport };
  }
  const endpointUrl = new URL(transport.endpoint);
  if (endpointUrl.protocol !== 'https:') {
    throw new Error('Production decisions endpoint must use HTTPS');
  }
  let resolvedTarget: { readonly address: string; readonly family: 4 | 6 } = {
    address: endpointUrl.hostname,
    family: 4,
  };
  return {
    liveTransport: {
      async resolve(_hostname, resolveSignal) {
        if (transport.lookup !== undefined) {
          const records = await transport.lookup(
            endpointUrl.hostname,
            resolveSignal,
          );
          const first = records[0];
          if (first === undefined) {
            throw new Error(`No address resolved for ${endpointUrl.hostname}`);
          }
          resolvedTarget = first;
        }
        return CUSTOM_SEND_PLACEHOLDER_IPV4;
      },
      send({ body }) {
        return sendToCustomEndpoint(
          endpointUrl,
          resolvedTarget.address,
          resolvedTarget.family,
          transport.caPem,
          geminiApiKey,
          body,
          signal,
        );
      },
    },
  };
}

function countVerdicts(ranked: DirectRankingResult['ranked']) {
  let apply = 0;
  let maybe = 0;
  let skip = 0;
  for (const rankedEntry of ranked) {
    if (rankedEntry.verdict === 'apply') {
      apply += 1;
    } else if (rankedEntry.verdict === 'maybe') {
      maybe += 1;
    } else {
      skip += 1;
    }
  }
  return { apply, maybe, skip };
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function resolveAbortExitCode(signal: AbortSignal): 130 | 143 {
  return signal.reason === 143 ? 143 : 130;
}

function mergeKeywordUnion(
  base: readonly string[] | undefined,
  inherited: readonly string[] | undefined,
): string[] | undefined {
  if (
    (base === undefined || base.length === 0) &&
    (inherited === undefined || inherited.length === 0)
  ) {
    return base === undefined ? undefined : [...base];
  }
  const merged = new Set<string>();
  for (const keyword of base ?? []) {
    merged.add(keyword);
  }
  for (const keyword of inherited ?? []) {
    merged.add(keyword);
  }
  return [...merged];
}

function mergeGreenhousePrefilter(
  resolved: Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>,
  prefilter: WorkerJobConfig['prefilter'],
): Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }> {
  if (resolved.source !== 'greenhouse' || prefilter === undefined) {
    return resolved;
  }
  const { filters } = resolved.settings;
  const titleIncludeKeywords = mergeKeywordUnion(
    filters.titleIncludeKeywords,
    prefilter.titleIncludeKeywords,
  );
  const titleExcludeKeywords = mergeKeywordUnion(
    filters.titleExcludeKeywords,
    prefilter.titleExcludeKeywords,
  );
  const locationIncludeKeywords = mergeKeywordUnion(
    filters.locationIncludeKeywords,
    prefilter.locationIncludeKeywords,
  );
  return {
    ...resolved,
    settings: {
      ...resolved.settings,
      filters: {
        ...filters,
        ...(titleIncludeKeywords === undefined ? {} : { titleIncludeKeywords }),
        ...(titleExcludeKeywords === undefined ? {} : { titleExcludeKeywords }),
        ...(locationIncludeKeywords === undefined
          ? {}
          : { locationIncludeKeywords }),
      },
    },
  };
}

function resolvePermittedSources(
  config: RuntimeConfig,
  workerConfig: WorkerJobConfig,
  nowIso: string,
): Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>[] {
  const permitted: Extract<
    EffectiveSourceSettings,
    { kind: 'fixture_ready' }
  >[] = [];

  for (const source of SOURCE_ORDER) {
    const entry = workerConfig.sources[source];
    if (!entry?.enabled) {
      continue;
    }
    const resolved = resolveSourceSettings({
      runtime: config,
      source,
      settings: {
        ...entry.settings,
        enabled: entry.enabled,
        policy: entry.policy,
      },
      now: nowIso,
    });
    if (resolved.kind !== 'fixture_ready') {
      throw new Error(
        `Source ${source} is not permitted in production (${resolved.blockReason})`,
      );
    }
    permitted.push(mergeGreenhousePrefilter(resolved, workerConfig.prefilter));
  }

  if (permitted.length === 0) {
    throw new Error('No enabled permitted sources found in workerConfig');
  }
  return permitted;
}

const GREENHOUSE_DETAIL_ID_PATTERN = /^[1-9]\d{0,18}$/u;

function isAllowedGreenhousePath(
  pathname: string,
  boards: readonly string[],
): boolean {
  for (const token of boards) {
    const departmentsPath = `/v1/boards/${token}/departments`;
    if (pathname === departmentsPath) {
      return true;
    }
    const detailPrefix = `/v1/boards/${token}/jobs/`;
    if (
      pathname.startsWith(detailPrefix) &&
      GREENHOUSE_DETAIL_ID_PATTERN.test(pathname.slice(detailPrefix.length))
    ) {
      return true;
    }
  }
  return false;
}

export function isAllowedTarget(
  settings: Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>,
  target: { source: SourceKey; phase: 'feed' | 'status'; url: URL },
): boolean {
  const { source, phase, url } = target;
  if (settings.source === 'jobicy') {
    const endpoint =
      phase === 'feed'
        ? settings.settings.feedEndpoint
        : settings.settings.statusEndpoint;
    return source === 'jobicy' && url.origin + url.pathname === endpoint;
  }
  if (settings.source === 'himalayas') {
    return (
      source === 'himalayas' &&
      phase === 'feed' &&
      url.origin + url.pathname === settings.settings.feedEndpoint
    );
  }
  return (
    source === 'greenhouse' &&
    phase === 'feed' &&
    url.origin === 'https://boards-api.greenhouse.io' &&
    isAllowedGreenhousePath(url.pathname, settings.settings.filters.boards)
  );
}

export function createDefaultProductionSeams(
  config: RuntimeConfig,
  clock: {
    readonly now: () => number;
    readonly utcNow: () => number;
    readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  },
): ProductionPipelineSeams {
  const db = createFirestore(config);
  const dispatch = createNodeHttpsDispatch();

  return {
    readWorkerJobConfig: (docId) => readWorkerJobConfig(db, docId),
    async runSourceIngestion(input) {
      const nowIso = () => new Date(clock.utcNow()).toISOString();
      const command = createIngestionCommand(
        Math.min(input.deadlineMs, clock.now() + DEFAULT_INGESTION_SLICE_MS),
        true,
      );
      const repository = createIngestionRepository(db, {
        now: nowIso,
        elapsedMs: clock.now,
        createDatasetId: () => input.datasetId,
        command,
      });
      const attempt = createHttpAttempt({
        now: nowIso,
        elapsedMs: clock.now,
        lookup: async (hostname, signal) => {
          signal.throwIfAborted();
          const records = await dnsLookup(hostname, { all: true });
          return records.map((record) => record.address);
        },
        dispatch,
        isAllowedTarget: (target) => isAllowedTarget(input.settings, target),
        scheduleTimeout(delayMs, onTimeout) {
          const timer = setTimeout(onTimeout, delayMs);
          return () => {
            clearTimeout(timer);
          };
        },
      });
      const pass = await runIngestionPass(
        {
          mode: 'production',
          target: input.target,
          settings: input.settings,
          signal: input.signal,
        },
        {
          repository,
          statusRepository: repository,
          command,
          attempt,
          now: nowIso,
          elapsedMs: clock.now,
          createRunId: randomUUID,
          sleep: (delayMs, signal) => clock.wait(delayMs, signal),
          jitterMs: () => 0,
          runDueMaintenance: () => Promise.resolve({ kind: 'ready' }),
        },
      );
      const fetchedCount =
        pass.kind === 'completed'
          ? pass.run.sources.reduce(
              (sum, sourceResult) =>
                sum + sourceResult.validatedFeedObservations,
              0,
            )
          : 0;
      return {
        kind: pass.kind,
        exitCode: pass.exitCode,
        fetchedCount,
      };
    },
    listActiveDatasetCandidates: (datasetId) =>
      listActiveDatasetCandidates(db, datasetId),
    directRankStore: createDirectRankStore(db, config.googleCloudProject),
    saveWorkerRunSummary: (summary) => saveWorkerRunSummary(db, summary),
    terminate: () => db.terminate(),
  };
}

/**
 * Executes one bounded production Cloud Run Job pass:
 * load workerConfig -> ingest enabled sources -> deduplicate -> direct rank -> persist summary.
 */
export async function executeProductionPipeline(
  input: ProductionPipelineInput,
): Promise<number> {
  const {
    config,
    workerEnv,
    screeningRuntime,
    logger,
    signal,
    now,
    utcNow,
    wait,
    createRunId,
    seams,
  } = input;

  if (workerEnv.geminiApiKey === null || config.aiBudget === null) {
    throw new Error(
      'Production pipeline requires GEMINI_API_KEY and configured aiBudget',
    );
  }
  const geminiApiKey = workerEnv.geminiApiKey;
  const { aiBudget } = config;
  const runId = createRunId();
  const startedAt = new Date(utcNow()).toISOString();
  const deadlineMs = now() + workerEnv.deadlineMs;

  try {
    const loadedConfig = await seams.readWorkerJobConfig(workerEnv.configDocId);
    if (loadedConfig === null) {
      throw new Error(
        `Missing workerConfig/${workerEnv.configDocId} document in Firestore`,
      );
    }
    const workerConfig = workerJobConfigSchema.parse(loadedConfig);
    const permittedSources = resolvePermittedSources(
      config,
      workerConfig,
      new Date(utcNow()).toISOString(),
    );
    const target: VerifiedProductionTarget = {
      environment: 'production',
      projectId: config.googleCloudProject,
    };

    const sourceNames: SourceKey[] = [];
    let fetchedCount = 0;
    let succeededSources = 0;

    for (const sourceSettings of permittedSources) {
      if (isSignalAborted(signal)) {
        break;
      }
      sourceNames.push(sourceSettings.source);
      const ingestionResult = await seams.runSourceIngestion({
        source: sourceSettings.source,
        datasetId: workerConfig.datasetId,
        settings: sourceSettings,
        target,
        signal,
        deadlineMs,
      });
      fetchedCount += ingestionResult.fetchedCount;
      if (
        ingestionResult.kind === 'completed' &&
        (ingestionResult.exitCode === 0 || ingestionResult.exitCode === 2)
      ) {
        succeededSources += 1;
      }
    }

    if (isSignalAborted(signal)) {
      const abortExitCode = resolveAbortExitCode(signal);
      const summary = workerRunSummarySchema.parse({
        runId,
        datasetId: workerConfig.datasetId,
        scopeId: workerConfig.scopeId,
        startedAt,
        endedAt: new Date(utcNow()).toISOString(),
        status: 'interrupted',
        sources: sourceNames,
        fetchedCount,
        deduplicatedCount: 0,
        rankedCount: 0,
        reusedCount: 0,
        unrankedCount: 0,
        verdictCounts: { apply: 0, maybe: 0, skip: 0 },
        interrupted: true,
        errorCode: abortExitCode === 143 ? 'sigterm' : 'cancelled',
      });
      await saveSummaryBestEffort(seams, summary, logger, geminiApiKey);
      logger.log('WARNING', 'Worker production run interrupted.', {
        operation: PRODUCTION_OPERATION,
        runId: summary.runId,
        datasetId: summary.datasetId,
        scopeId: summary.scopeId,
        status: summary.status,
        exitCode: abortExitCode,
      });
      return abortExitCode;
    }

    if (succeededSources === 0) {
      const summary = workerRunSummarySchema.parse({
        runId,
        datasetId: workerConfig.datasetId,
        scopeId: workerConfig.scopeId,
        startedAt,
        endedAt: new Date(utcNow()).toISOString(),
        status: 'failed',
        sources: sourceNames,
        fetchedCount,
        deduplicatedCount: 0,
        rankedCount: 0,
        reusedCount: 0,
        unrankedCount: 0,
        verdictCounts: { apply: 0, maybe: 0, skip: 0 },
        interrupted: false,
        errorCode: 'ingestion_failed',
      });
      await saveSummaryBestEffort(seams, summary, logger, geminiApiKey);
      logger.log(
        'ERROR',
        'Worker production ingestion failed for all sources.',
        {
          operation: PRODUCTION_OPERATION,
          runId: summary.runId,
          datasetId: summary.datasetId,
          scopeId: summary.scopeId,
          sources: sourceNames,
        },
      );
      return 1;
    }

    const candidates = await seams.listActiveDatasetCandidates(
      workerConfig.datasetId,
    );
    const deduplicated = deduplicateByVacancy(candidates);
    const prefiltered = prefilterCandidates(
      deduplicated.items,
      workerConfig.prefilter,
    );
    const meterBinding: RankingDecisionsMeterBinding = {
      providerProjectId: config.googleCloudProject,
      model: rankingDecisionsModel,
      endpoint: rankingDecisionsEndpoint,
    };

    const ranking = await runDirectRanking(
      {
        datasetId: workerConfig.datasetId,
        scopeId: workerConfig.scopeId,
        profile: workerConfig.profile,
        candidates: prefiltered.items,
        meterBinding,
        modelProfile: {
          model: rankingDecisionsModel,
          maxInputTokens: rankingDecisionsInputLimit,
          maxCompletionTokens: 0,
        },
        dailyRequestLimit: aiBudget.maxRequestsPerRun,
        deadlineMs,
        runtimeSettings: screeningRuntime,
      },
      {
        store: seams.directRankStore,
        now,
        utcNow,
        signal,
        wait,
        loadCredential: () => Promise.resolve(geminiApiKey),
        ...buildDirectRankingTransport(
          seams.liveTransport,
          geminiApiKey,
          signal,
        ),
      },
    );

    const rankedCount = ranking.ranked.filter(
      (rankedEntry) => !rankedEntry.reused,
    ).length;
    const reusedCount = ranking.ranked.filter(
      (rankedEntry) => rankedEntry.reused,
    ).length;
    const unrankedCount = ranking.unranked.length;
    const verdictCounts = countVerdicts(ranking.ranked);
    const aborted = isSignalAborted(signal);
    const interrupted = aborted || ranking.interrupted;

    let status: WorkerRunStatus = 'completed';
    let errorCode: string | null = null;
    let exitCode = 0;

    if (aborted) {
      status = 'interrupted';
      exitCode = resolveAbortExitCode(signal);
      errorCode = exitCode === 143 ? 'sigterm' : 'cancelled';
    } else if (ranking.locked) {
      status = 'locked';
    } else if (interrupted || unrankedCount > 0) {
      status = 'partial';
    }

    const summary = workerRunSummarySchema.parse({
      runId,
      datasetId: workerConfig.datasetId,
      scopeId: workerConfig.scopeId,
      startedAt,
      endedAt: new Date(utcNow()).toISOString(),
      status,
      sources: sourceNames,
      fetchedCount,
      deduplicatedCount: deduplicated.items.length,
      prefilteredCount: prefiltered.prefilteredCount,
      rankedCount,
      reusedCount,
      unrankedCount,
      verdictCounts,
      interrupted,
      errorCode,
    });

    if (aborted) {
      await saveSummaryBestEffort(seams, summary, logger, geminiApiKey);
    } else {
      await seams.saveWorkerRunSummary(summary);
    }

    logger.log(
      aborted ? 'WARNING' : 'INFO',
      aborted
        ? 'Worker production run interrupted.'
        : 'Worker production run completed.',
      {
        operation: PRODUCTION_OPERATION,
        runId: summary.runId,
        datasetId: summary.datasetId,
        scopeId: summary.scopeId,
        status: summary.status,
        locked: ranking.locked,
        sources: summary.sources,
        fetchedCount: summary.fetchedCount,
        deduplicatedCount: summary.deduplicatedCount,
        prefilteredCount: summary.prefilteredCount,
        rankedCount: summary.rankedCount,
        reusedCount: summary.reusedCount,
        unrankedCount: summary.unrankedCount,
        verdictCounts: summary.verdictCounts,
        interrupted: summary.interrupted,
        errorCode: summary.errorCode,
        exitCode,
      },
    );

    return exitCode;
  } finally {
    await seams.terminate();
  }
}

async function saveSummaryBestEffort(
  seams: ProductionPipelineSeams,
  summary: WorkerRunSummary,
  logger: Logger,
  secretToRedact: string,
): Promise<void> {
  try {
    await seams.saveWorkerRunSummary(summary);
  } catch (error: unknown) {
    // Best-effort telemetry write: on SIGTERM (143) or total ingestion failure (1),
    // failing to persist the summary must not mask the primary process exit code.
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage =
      secretToRedact.length > 0
        ? rawMessage.replaceAll(secretToRedact, '[REDACTED]')
        : rawMessage;
    logger.log('WARNING', 'Failed to persist non-normal worker run summary.', {
      operation: PRODUCTION_OPERATION,
      runId: summary.runId,
      error: safeMessage,
    });
  }
}
