import type {
  FetchedDelta,
  SourceHealth,
  SourceKey,
  StopCode,
  VacancyObservation,
} from '@job-scout/core';
import {
  FINALIZATION_TIME_MS,
  withIngestionOpportunity,
  type Lease,
  type SourceConclusion,
} from '@job-scout/firestore';
import type {
  EffectiveSourceSettings,
  PageCursor,
  PageResult,
  SourceGet,
} from './config.ts';
import { createPageHistory } from './preview.ts';
import { runDurableAttempt, type FeedAttempts } from './run-attempt.ts';
import type { RunIngestionDeps } from './run-contracts.ts';
import { sourceErrorSchema } from './source-error.ts';
import {
  DEFAULT_MAX_DETAIL_FETCHES,
  readGreenhousePage,
} from './sources/greenhouse.ts';
import { readHimalayasPage } from './sources/himalayas.ts';
import { readJobicyPage } from './sources/jobicy.ts';

type Ready = Extract<EffectiveSourceSettings, { kind: 'fixture_ready' }>;
interface FeedResult {
  conclusion: SourceConclusion;
  uncertain: boolean;
  state: FeedAttempts;
  nextOrdinal: number;
}
interface AttemptStop {
  kind: 'stop';
  stops: readonly StopCode[];
  uncertain?: boolean;
}
type PageOutcome =
  | AttemptStop
  | { kind: 'retry'; failure: StopCode; settledAtMs: number }
  | {
      kind: 'page';
      next: PageCursor | null;
      pendingObservations?: readonly VacancyObservation[];
    };

const noFetched: FetchedDelta = {
  pages: 0,
  recordsReturned: 0,
  validatedFeedObservations: 0,
  invalidItems: 0,
  repeatItems: 0,
};

export function feedConclusion(
  stops: readonly StopCode[],
  useful = false,
  source: SourceKey = 'jobicy',
): SourceConclusion {
  const first = stops[0];
  let outcome: SourceConclusion['collection']['outcome'] = 'failed';
  let errorClass: SourceConclusion['collection']['errorClass'] = null;
  switch (first) {
    case 'exhausted':
      outcome = 'success';
      break;
    case 'cancelled':
      outcome = 'cancelled';
      break;
    case 'time_cap':
    case 'firestore_cap':
    case 'page_cap':
    case 'item_cap':
    case 'attempt_cap':
    case 'byte_cap':
    case 'capacity':
      outcome = 'bounded';
      break;
    case 'blocked':
    case 'rate_wait':
    case 'spacing_wait':
    case 'cleanup_pending':
    case 'commit_uncertain':
    case 'source_disabled':
    case 'policy_missing':
    case 'policy_expired':
    case 'policy_blocked':
    case 'policy_unresolved':
    case 'live_mode_blocked':
    case 'unsupported_source':
    case 'invalid_settings':
      outcome = 'deferred';
      break;
    case 'access_denied':
      errorClass = 'access';
      break;
    case 'transport':
      errorClass = 'transport';
      break;
    case 'timeout':
      errorClass = 'timeout';
      break;
    case 'provider_unavailable':
    case 'rate_limit':
    case 'http_error':
      errorClass = 'provider';
      break;
    case 'storage_failure':
    case 'unusable_record':
    case 'lease_lost':
    case 'step_conflict':
      errorClass = 'storage';
      break;
    default:
      errorClass = 'invalid_response';
  }
  if (outcome === 'failed' && useful) {
    outcome = 'partial';
  }
  return {
    source,
    collection: { outcome, errorClass },
    status: { outcome: 'not_applicable', errorClass: null },
    feedRemainder:
      first === 'exhausted' || first === 'capacity' ? 'known' : 'unknown',
    stopCodes: [...new Set(stops)],
  };
}

export async function runFixtureFeed({
  deps,
  lease,
  runId,
  settings: effective,
  signal,
  health,
  workDeadlineMs,
}: {
  deps: RunIngestionDeps;
  lease: Lease;
  runId: string;
  settings: Ready;
  signal: AbortSignal;
  health: SourceHealth | undefined;
  workDeadlineMs: number;
}): Promise<FeedResult> {
  const { settings, policyRevision, source: sourceKey } = effective;
  const { budgets } = settings;
  const startMs = deps.elapsedMs();
  const feedDeadlineMs = Math.min(
    workDeadlineMs,
    deps.command.deadlineMs - FINALIZATION_TIME_MS,
    startMs + budgets.maxElapsedMs,
    startMs + budgets.feedElapsedMs,
  );
  const state: FeedAttempts = {
    sequence: 0,
    count: 0,
    bytes: 0,
    lastStartMs: null,
    retryNotBefore: health?.collection.retryNotBefore ?? null,
  };
  const seen = new Set<string>();
  const pageHistory = createPageHistory();
  let pages = 0;
  let nextOrdinal = 0;
  let recordsReturned = 0;
  let detailFetchesUsed = 0;
  let useful = false;
  const boardHealth: { succeeded: number; lastSkippedError: StopCode | null } =
    {
      succeeded: 0,
      lastSkippedError: null,
    };
  const delivery = { hasCapacityDeferrals: false };
  let cursor: PageCursor | null = null;

  function currentBlock(): StopCode | null {
    if (signal.aborted) {
      return 'cancelled';
    }
    const blockedReason = health?.blockedReason ?? null;
    if (blockedReason !== null) {
      return blockedReason;
    }
    if (settings.policy === null || deps.now() >= settings.policy.validUntil) {
      return 'policy_expired';
    }
    if (health?.suspensionReason === 'operational_failures') {
      return 'blocked';
    }
    if ((health?.retryReceiptUncertain ?? null) !== null) {
      return 'commit_uncertain';
    }
    if (deps.now() >= lease.expiresAt) {
      return 'lease_lost';
    }
    return null;
  }

  const maxBody = () =>
    Math.min(
      budgets.maxFeedBodyBytes,
      budgets.maxFeedBytes - state.bytes,
      budgets.maxBytes - state.bytes,
    );

  const phaseExpired = () => deps.elapsedMs() >= feedDeadlineMs;

  function processingStops(...reasons: StopCode[]): StopCode[] {
    const stops: StopCode[] = [];
    const gate = currentBlock();
    if (gate !== null) {
      stops.push(gate);
    }
    if (gate !== 'access_denied' && reasons.includes('access_denied')) {
      stops.push('access_denied');
    }
    if (phaseExpired()) {
      stops.push('time_cap');
    }
    for (const reason of reasons) {
      if (!stops.includes(reason)) {
        stops.push(reason);
      }
    }
    return stops;
  }

  function schedulingStops(
    waitUntilMs: number,
    spacingUntilMs: number,
  ): StopCode[] {
    const stops = processingStops();
    if (state.count >= Math.min(budgets.maxFeedAttempts, budgets.maxAttempts)) {
      stops.push('attempt_cap');
    }
    if (pages >= budgets.maxPages) {
      stops.push('page_cap');
    }
    if (recordsReturned >= budgets.maxRecords) {
      stops.push('item_cap');
    }
    if (maxBody() <= 0) {
      stops.push('byte_cap');
    }
    if (waitUntilMs >= feedDeadlineMs && waitUntilMs > deps.elapsedMs()) {
      stops.push('rate_wait');
    }
    if (spacingUntilMs >= feedDeadlineMs && spacingUntilMs > deps.elapsedMs()) {
      stops.push('spacing_wait');
    }
    return stops;
  }

  function withStorageCap(stops: readonly StopCode[]): StopCode[] {
    const caps: readonly StopCode[] = [
      'attempt_cap',
      'page_cap',
      'item_cap',
      'byte_cap',
      'rate_wait',
      'spacing_wait',
    ];
    const index = stops.findIndex((stop) => caps.includes(stop));
    if (index < 0) {
      return [...stops, 'firestore_cap'];
    }
    return [...stops.slice(0, index), 'firestore_cap', ...stops.slice(index)];
  }

  async function commit(
    fetchedDelta: FetchedDelta,
    observations: readonly VacancyObservation[],
  ): Promise<AttemptStop | null> {
    const result = await deps.repository.commitObservations({
      lease,
      runId,
      source: sourceKey,
      sequence: state.sequence,
      observations,
      fetchedDelta,
    });
    if (result.kind === 'refused' || result.kind === 'uncertain') {
      const stops =
        result.reason === 'firestore_cap' || result.reason === 'time_cap'
          ? processingStops(result.reason)
          : [result.reason];
      return {
        kind: 'stop',
        stops,
        uncertain:
          result.kind === 'uncertain' || result.reason === 'commit_uncertain',
      };
    }
    state.sequence += 1;
    const counts = result.delta;
    pages += counts.fetched.pages;
    recordsReturned += counts.fetched.recordsReturned;
    const { newRecords, modifiedRecords, unchangedRecords, dateOnlyRecords } =
      counts.committed;
    useful =
      useful ||
      newRecords > 0 ||
      modifiedRecords > 0 ||
      unchangedRecords > 0 ||
      dateOnlyRecords > 0;
    delivery.hasCapacityDeferrals ||= counts.capacityDeferredRecords > 0;
    return null;
  }

  async function accountPage(
    page: PageResult,
    repeat: StopCode | null,
  ): Promise<PageOutcome> {
    if (!page.ok && page.returnedCount === null) {
      return { kind: 'stop', stops: processingStops(page.error.kind) };
    }
    const fetched = {
      ...noFetched,
      recordsReturned: page.returnedCount ?? 0,
      pages: Number(page.ok),
    };
    const observations: VacancyObservation[] = [];
    if (page.ok) {
      for (const item of page.items) {
        if (!item.ok) {
          fetched.invalidItems += 1;
          continue;
        }
        fetched.validatedFeedObservations += 1;
        const id = item.observation.identity.recordId;
        if (seen.has(id)) {
          fetched.repeatItems += 1;
          continue;
        }
        seen.add(id);
        if (repeat === null) {
          observations.push(item.observation);
        }
      }
    }
    // A confirmed response can still contribute counts under its work hold.
    const rejected = await commit(fetched, []);
    if (rejected !== null) {
      if (
        !rejected.uncertain &&
        !page.ok &&
        page.error.kind === 'access_denied'
      ) {
        return {
          ...rejected,
          stops: processingStops('access_denied', ...rejected.stops),
        };
      }
      return rejected;
    }
    if (!page.ok) {
      return { kind: 'stop', stops: processingStops(page.error.kind) };
    }
    if (repeat !== null) {
      return { kind: 'stop', stops: processingStops(repeat) };
    }
    // Greenhouse boards have variable sizes, so commit their observation batches
    // outside the zero-item opportunity hold to reserve each batch's exact cost.
    if (effective.source === 'greenhouse' && observations.length > 0) {
      return {
        kind: 'page',
        next: page.next,
        pendingObservations: observations,
      };
    }
    for (let offset = 0; offset < observations.length; offset += 20) {
      const stops = processingStops();
      if (stops.length > 0) {
        return { kind: 'stop', stops };
      }
      const failed = await commit(
        noFetched,
        observations.slice(offset, offset + 20),
      );
      if (failed !== null) {
        return failed;
      }
    }
    return { kind: 'page', next: page.next };
  }

  async function fetchPage(
    requestOrdinal: number,
    attemptNumber: 1 | 2,
  ): Promise<PageOutcome> {
    const atEntry = deps.elapsedMs();
    const remainingLeaseMs =
      Date.parse(lease.expiresAt) - Date.parse(deps.now());
    const deadlineMs = Math.min(
      feedDeadlineMs,
      atEntry + remainingLeaseMs,
      atEntry + budgets.attemptTimeoutMs,
    );
    const maxBodyBytes = maxBody();
    const evidence: { failure: PageOutcome | null; repeat: StopCode | null } = {
      failure: null,
      repeat: null,
    };
    const get: SourceGet = async (request) => {
      const before = state.count;
      const reply = await runDurableAttempt({
        deps,
        state,
        lease,
        runId,
        signal,
        request,
        requestOrdinal,
        attemptNumber,
        maxBodyBytes,
        deadlineMs,
        currentBlock,
      });
      if (state.count > before && attemptNumber === 1) {
        nextOrdinal += 1;
      }
      if (
        reply.kind === 'completed' &&
        reply.stop === null &&
        reply.result.kind === 'json_body'
      ) {
        return {
          ok: true,
          body: reply.result.body,
          headersAt: reply.result.response.headersAt,
        };
      }
      const stop =
        reply.kind === 'unconfirmed'
          ? reply.reason
          : (reply.stop ?? 'transport');
      if (state.count > before && attemptNumber === 1) {
        nextOrdinal += 1;
      }
      if (
        reply.kind === 'completed' &&
        reply.retryable &&
        attemptNumber === 1
      ) {
        evidence.failure = {
          kind: 'retry',
          failure: stop,
          settledAtMs: deps.elapsedMs(),
        };
      } else {
        evidence.failure = {
          kind: 'stop',
          stops: [stop],
          uncertain: reply.kind === 'unconfirmed' && reply.uncertain,
        };
      }
      const safe = sourceErrorSchema.safeParse({ kind: stop });
      return {
        ok: false,
        error: safe.success ? safe.data : { kind: 'transport' },
        httpStatus: null,
      };
    };
    const inspectPage = (value: {
      jobs: readonly unknown[];
      next: PageCursor | null;
    }) => {
      // The wire decoder has the returned count before normalization begins.
      if (phaseExpired()) {
        return 'time_cap' as const;
      }
      evidence.repeat = pageHistory(value);
      return null;
    };
    let page: PageResult;
    if (effective.source === 'jobicy') {
      page = await readJobicyPage(
        {
          settings: effective.settings,
          cursor,
          remainingItems: budgets.maxRecords - recordsReturned,
          observedAt: deps.now(),
          runId,
          policyRevision,
        },
        get,
        inspectPage,
      );
    } else if (effective.source === 'himalayas') {
      page = await readHimalayasPage(
        {
          settings: effective.settings,
          cursor,
          remainingItems: budgets.maxRecords - recordsReturned,
          observedAt: deps.now(),
          runId,
          policyRevision,
        },
        get,
        inspectPage,
      );
    } else {
      const maxDetailFetches =
        effective.settings.budgets.maxDetailFetches ??
        DEFAULT_MAX_DETAIL_FETCHES;
      const fetchDetail: SourceGet = async (request) => {
        if (signal.aborted) {
          return {
            ok: false,
            error: { kind: 'cancelled' },
            httpStatus: null,
          };
        }
        const detailEntry = deps.elapsedMs();
        const detailLeaseRemainingMs =
          Date.parse(lease.expiresAt) - Date.parse(deps.now());
        const detailDeadlineMs = Math.min(
          feedDeadlineMs,
          detailEntry + detailLeaseRemainingMs,
          detailEntry + budgets.attemptTimeoutMs,
        );
        const reply = await deps.attempt({
          request,
          attemptId: {
            runId,
            source: 'greenhouse',
            phase: 'feed',
            requestOrdinal,
            attemptNumber: 1,
          },
          maxBodyBytes: maxBody(),
          deadlineMs: detailDeadlineMs,
          signal,
          authorizeAndStart: async (start) => ({
            started: true,
            response: await start(),
          }),
        });
        if (reply.kind === 'json_body') {
          return {
            ok: true,
            body: reply.body,
            headersAt: reply.response.headersAt,
          };
        }
        if (reply.kind === 'http_error') {
          return {
            ok: false,
            error: { kind: 'http_error' },
            httpStatus: reply.response.status,
          };
        }
        const safe = sourceErrorSchema.safeParse({ kind: reply.reason });
        return {
          ok: false,
          error: safe.success ? safe.data : { kind: 'transport' },
          httpStatus:
            reply.kind === 'failed' ? (reply.response?.status ?? null) : null,
        };
      };
      page = await readGreenhousePage(
        {
          settings: effective.settings,
          cursor,
          remainingItems: budgets.maxRecords - recordsReturned,
          observedAt: deps.now(),
          runId,
          policyRevision,
        },
        get,
        inspectPage,
        {
          fetchDetail,
          remainingDetailFetches: Math.max(
            0,
            maxDetailFetches - detailFetchesUsed,
          ),
        },
      );
      if (page.ok) {
        detailFetchesUsed += page.detailFetchesUsed ?? 0;
      }
    }
    if (page.ok && page.skippedBoardError !== undefined) {
      if (evidence.failure?.kind === 'retry') {
        return evidence.failure;
      }
      boardHealth.lastSkippedError = page.skippedBoardError;
      return { kind: 'page', next: page.next };
    }
    if (evidence.failure !== null) {
      return evidence.failure;
    }
    if (page.ok) {
      boardHealth.succeeded += 1;
    }
    return accountPage(page, evidence.repeat);
  }

  async function opportunity(
    requestOrdinal: number,
    attemptNumber: 1 | 2,
    retryUntilMs: number,
  ): Promise<PageOutcome> {
    const elapsed = deps.elapsedMs();
    const waitMs =
      state.retryNotBefore === null
        ? 0
        : Date.parse(state.retryNotBefore) - Date.parse(deps.now());
    const waitUntilMs = Math.max(retryUntilMs, elapsed + Math.max(0, waitMs));
    const spacingUntilMs =
      state.lastStartMs === null
        ? elapsed
        : state.lastStartMs + budgets.minRequestSpacingMs;
    const earliest = Math.max(waitUntilMs, spacingUntilMs);
    const initialStops = schedulingStops(waitUntilMs, spacingUntilMs);
    const expectedItems =
      settings.source === 'greenhouse' ? 0 : settings.filters.count;
    const willFit = await withIngestionOpportunity<PageOutcome>(
      deps.command,
      expectedItems,
      async () => {
        if (initialStops.length > 0) {
          return { kind: 'stop', stops: initialStops };
        }
        if (earliest > elapsed) {
          try {
            await deps.sleep(earliest - elapsed, signal);
          } catch {
            return {
              kind: 'stop',
              stops: [signal.aborted ? 'cancelled' : 'interrupted'],
            };
          }
          const stops = schedulingStops(waitUntilMs, spacingUntilMs);
          if (stops.length > 0) {
            return { kind: 'stop', stops };
          }
          if (
            state.retryNotBefore !== null &&
            state.retryNotBefore > deps.now()
          ) {
            return { kind: 'stop', stops: ['rate_wait'] };
          }
          if (deps.elapsedMs() < earliest) {
            return {
              kind: 'stop',
              stops: [
                waitUntilMs >= spacingUntilMs ? 'rate_wait' : 'spacing_wait',
              ],
            };
          }
        }
        return fetchPage(requestOrdinal, attemptNumber);
      },
    );
    return willFit ?? { kind: 'stop', stops: withStorageCap(initialStops) };
  }

  function finish(stops: readonly StopCode[], uncertain = false): FeedResult {
    return {
      conclusion: feedConclusion(stops, useful, sourceKey),
      uncertain,
      state,
      nextOrdinal,
    };
  }

  async function checkMaintenance(): Promise<FeedResult | null> {
    if (signal.aborted) {
      return finish(['cancelled']);
    }
    const result = await deps.runDueMaintenance({
      lease,
      now: deps.now(),
      deadlineMs: feedDeadlineMs,
      signal,
    });
    if (result.kind === 'ready') {
      return null;
    }
    if (result.kind === 'maintenance_only') {
      return finish(['exhausted']);
    }
    return finish(['cleanup_pending', result.reason]);
  }

  for (let ordinal = 0; ; ordinal += 1) {
    let step = await opportunity(ordinal, 1, 0);
    if (step.kind === 'retry') {
      const waiting = Math.max(
        0,
        Date.parse(state.retryNotBefore ?? deps.now()) - Date.parse(deps.now()),
      );
      const jitter = deps.jitterMs();
      const delay = Number.isFinite(jitter)
        ? Math.min(250, Math.max(0, jitter))
        : 0;
      const retryUntil =
        Math.max(step.settledAtMs + 1_000, deps.elapsedMs() + waiting) + delay;
      const maintenance = await checkMaintenance();
      if (maintenance !== null) {
        return maintenance;
      }
      const settled = step.failure;
      step = await opportunity(ordinal, 2, retryUntil);
      if (step.kind === 'stop' && step.stops[0] === 'rate_wait') {
        return finish([...step.stops, settled], step.uncertain);
      }
    }
    if (step.kind === 'stop') {
      return finish(step.stops, step.uncertain);
    }
    if (step.kind !== 'page') {
      return finish([step.failure]);
    }
    if (step.pendingObservations !== undefined) {
      for (
        let offset = 0;
        offset < step.pendingObservations.length;
        offset += 20
      ) {
        const stops = processingStops();
        if (stops.length > 0) {
          return finish(stops);
        }
        const failed = await commit(
          noFetched,
          step.pendingObservations.slice(offset, offset + 20),
        );
        if (failed !== null) {
          return finish(failed.stops, failed.uncertain);
        }
      }
    }
    const maintenance = await checkMaintenance();
    if (maintenance !== null) {
      return maintenance;
    }
    if (signal.aborted) {
      return finish(['cancelled']);
    }
    if (step.next === null) {
      const stops = processingStops();
      if (stops.length > 0) {
        return finish(stops);
      }
      if (
        sourceKey === 'greenhouse' &&
        boardHealth.succeeded === 0 &&
        boardHealth.lastSkippedError !== null
      ) {
        return finish([boardHealth.lastSkippedError]);
      }
      return finish(
        delivery.hasCapacityDeferrals ? ['capacity'] : ['exhausted'],
      );
    }
    cursor = step.next;
  }
}
