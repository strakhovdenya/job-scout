import { randomUUID } from 'node:crypto';
import {
  prepareGroqScreeningAttempt,
  runGroqScreeningAttempt,
  screeningInstructionVersionV2,
  type GroqScreeningResult,
  type PreparedGroqScreeningAttempt,
} from '@job-scout/agent';
import {
  hashIngestionJson,
  rankingDecisionsVersion,
  prepareScreeningBasis,
  type ScreeningBasisV1,
} from '@job-scout/core';
import {
  createScreeningRepository,
  type ScreeningLease,
  type ScreeningRepository,
  type ScreeningSettlement,
  type ScreeningWorkIdentity,
  type ScreeningWorkRow,
} from '@job-scout/firestore';
import {
  admittedInputs,
  boundedEffect,
  dispatchWindow,
  durableCampaignDigest,
  getAdmission,
  getAdmissionV3,
  matchesAllowance,
  workCutoff,
} from './admission.ts';
import { executeGroupCampaign } from './group-execution.ts';
import { buildDurableTrace } from './trace.ts';
import type { admitRanking, RankingRun } from '../ranking-evaluation.ts';
import type {
  admitDecisions,
  DecisionsRun,
} from '../ranking-decisions-evaluation.ts';
import type {
  DurableScreeningCommand,
  DurableScreeningCommandV3,
  DurableScreeningEffects,
  DurableScreeningRun,
  DurableScreeningRunV3,
} from './contracts.ts';

type Admission = NonNullable<Awaited<ReturnType<typeof getAdmission>>>;
interface Work {
  basis: ScreeningBasisV1;
  prepared: PreparedGroqScreeningAttempt;
  identity: ScreeningWorkIdentity;
  row: ScreeningWorkRow;
}

function settlementOf(result: GroqScreeningResult): ScreeningSettlement {
  const {
    delivery,
    usage,
    partialUsage,
    metering,
    validatedResponse,
    rawOutcome,
    retryAfterMs,
    observedStart,
    receiptDigest,
  } = result;
  const evidence = {
    delivery,
    usage,
    ...(partialUsage ? { partialUsage } : {}),
    ...(metering ? { metering } : {}),
    ...(validatedResponse === undefined ? {} : { validatedResponse }),
    rawOutcome,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(observedStart === undefined ? {} : { observedStart }),
    ...(receiptDigest === undefined ? {} : { receiptDigest }),
  };
  if (result.kind === 'accepted') {
    return { ...evidence, kind: 'accepted', decision: result.decision };
  }
  if (result.kind === 'refused') {
    return { ...evidence, kind: 'refused' };
  }
  switch (result.reason) {
    case 'connection_lost':
    case 'temporary_status':
    case 'attempt_timeout':
    case 'cleanup_uncertain':
      return { ...evidence, kind: 'retryable' };
    case 'rate_limited':
      return { ...evidence, kind: 'rate_limited' };
    case 'cancelled':
      return { ...evidence, kind: 'cancelled' };
    default:
      return { ...evidence, kind: 'permanent' };
  }
}

async function registerCampaign(
  repository: ScreeningRepository,
  admission: Admission,
  effects: DurableScreeningEffects,
  lease: ScreeningLease,
) {
  const cutoff = workCutoff(lease);
  const catalog = await admittedInputs(
    effects,
    Math.min(cutoff, effects.now() + 5_000),
  );
  if (!catalog) {
    return null;
  }
  const { manifest } = admission.command;
  const campaignDigest = durableCampaignDigest(
    manifest,
    screeningInstructionVersionV2,
  );
  const cases: Work[] = [];
  for (const { caseId, vacancy } of catalog.inputs.cases) {
    if (effects.now() >= cutoff || effects.signal.aborted) {
      return null;
    }
    const basis = prepareScreeningBasis(catalog.profile, vacancy);
    if (basis.kind !== 'ok') {
      return null;
    }
    const prepared = prepareGroqScreeningAttempt(basis.value, manifest.profile);
    if (prepared.kind !== 'ok') {
      return null;
    }
    const identity = {
      caseId,
      campaignId: manifest.campaignId,
      campaignDigest,
      caseDigest: hashIngestionJson([
        'b1-screening-case-v1',
        basis.value.input,
        prepared.value.request.identitySha256,
      ]),
      basis: basis.value.identity,
      requestDigest: prepared.value.request.bodySha256,
    };
    if (admission.target.store.continuity !== 'current') {
      const restored = await repository.readCase(identity);
      if (!restored) {
        continue;
      }
      if (
        hashIngestionJson(restored.identity) !== hashIngestionJson(identity)
      ) {
        return null;
      }
      cases.push({
        basis: basis.value,
        prepared: prepared.value,
        identity,
        row: restored,
      });
      continue;
    }
    const registered = await repository.registerWork({
      operationId: hashIngestionJson([
        'register',
        lease.token,
        identity.caseId,
      ]),
      lease,
      identity,
    });
    if (registered.kind !== 'confirmed') {
      return null;
    }
    cases.push({
      basis: basis.value,
      prepared: prepared.value,
      identity,
      row: registered.value,
    });
  }
  return { cases, revision: catalog.inputs.revision };
}

function executeOpportunity(
  repository: ScreeningRepository,
  admission: Admission,
  effects: DurableScreeningEffects,
  lease: ScreeningLease,
) {
  const { capability } = admission;
  const { signal, now, utcNow } = effects;
  const { offlineTransport } = effects;
  const { commandCutoff, getCredential, isCurrent, recheck, pace } =
    dispatchWindow(admission, lease, effects);

  return async function process(
    work: Work,
  ): Promise<
    | 'continue'
    | 'stop'
    | 'credential_refused'
    | 'dispatch_uncertain'
    | 'settlement_unconfirmed'
  > {
    const { basis, identity } = work;
    let prepared = work.prepared;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!isCurrent()) {
        return 'stop';
      }
      const balance = await repository.readAllowance(capability.scopeId);
      if (!balance || !matchesAllowance(capability, balance)) {
        return 'stop';
      }
      if (!(await pace(Math.max(0, balance.nextEligibleAtMs - utcNow())))) {
        return 'stop';
      }
      const utc = utcNow();
      const timeLeft = Math.min(
        ...balance.meters.map(({ endsAtMs }) => endsAtMs - utc),
        capability.expiresAtMs - utc,
      );
      const executionDeadlineMs = Math.min(
        commandCutoff,
        now() + Math.min(timeLeft, 30_000),
      );
      if (executionDeadlineMs <= now() || !isCurrent()) {
        return 'stop';
      }
      const op = randomUUID();
      const claim = await repository.claimAndReserve({
        operationId: op,
        lease,
        identity,
        scopeId: capability.scopeId,
        ledgerGeneration: capability.ledgerGeneration,
        charge: prepared.charge,
        ...(capability.mode === 'live_integration'
          ? { meterPolicy: capability.meters }
          : {}),
      });
      if (claim.kind !== 'confirmed') {
        if (claim.kind === 'refused' && claim.reason === 'quota_exhausted') {
          work.row = { ...work.row, quotaDeferred: true };
          return 'stop';
        }
        if (
          claim.kind === 'refused' &&
          ['work_unavailable', 'work_terminal', 'retry_deferred'].includes(
            claim.reason,
          )
        ) {
          return 'continue';
        }
        return 'stop';
      }
      if (!(await recheck(executionDeadlineMs))) {
        return 'stop';
      }
      const credential = await getCredential(executionDeadlineMs);
      if (credential === null) {
        return 'credential_refused';
      }
      const attemptState: {
        permission?: 'confirmed' | 'refused' | 'uncertain';
      } = {};
      const result = await runGroqScreeningAttempt(prepared, {
        basis,
        signal,
        now,
        executionDeadlineMs,
        cleanupDeadlineMs: Math.min(commandCutoff, executionDeadlineMs + 500),
        credential,
        ...(offlineTransport ? { offlineTransport } : {}),
        async authorizeAndStart(start) {
          if (!(await recheck(executionDeadlineMs))) {
            return;
          }
          const permission = await repository.markDispatchAuthorized({
            operationId: op + '-authorize',
            lease,
            identity,
            attemptId: claim.value.id,
            deadlineMs: executionDeadlineMs,
          });
          attemptState.permission = permission.kind;
          if (permission.kind !== 'confirmed') {
            return;
          }
          if (
            !(await repository.confirmDispatch({
              lease,
              identity,
              attemptId: claim.value.id,
              scopeId: capability.scopeId,
              ledgerGeneration: capability.ledgerGeneration,
              deadlineMs: executionDeadlineMs,
            })) ||
            !(await recheck(executionDeadlineMs))
          ) {
            return;
          }
          start({
            signal,
            expiresAtMs: Math.min(
              executionDeadlineMs,
              permission.value.authorizationUntilMs ?? 0,
            ),
            isCurrent: () => {
              const utc = utcNow();
              return (
                isCurrent() &&
                utc >= balance.nextEligibleAtMs &&
                balance.meters.every(
                  ({ startsAtMs, endsAtMs }) =>
                    startsAtMs <= utc && utc < endsAtMs,
                )
              );
            },
          });
        },
      });
      if (attemptState.permission === 'uncertain') {
        return 'dispatch_uncertain';
      }
      if (attemptState.permission !== 'confirmed') {
        return 'stop';
      }
      let settlement = settlementOf(result);
      if (settlement.kind === 'accepted' && !(await recheck())) {
        const { decision: _withheld, ...evidence } = settlement;
        settlement = { ...evidence, kind: 'cancelled' };
      }
      const recorded = await repository.settleAttempt({
        operationId: op + '-settle',
        lease,
        identity,
        attemptId: claim.value.id,
        settlement,
        publicationAllowed: isCurrent,
      });
      if (recorded.kind !== 'confirmed') {
        return 'settlement_unconfirmed';
      }
      work.row = recorded.value;
      if (
        settlement.kind === 'rate_limited' ||
        settlement.kind === 'cancelled'
      ) {
        return 'stop';
      }
      if (
        settlement.kind !== 'retryable' ||
        attempt === 1 ||
        !(await pace(1_000))
      ) {
        return 'continue';
      }
      const next = prepareGroqScreeningAttempt(
        basis,
        admission.command.manifest.profile,
      );
      if (
        next.kind !== 'ok' ||
        next.value.request.identitySha256 !== prepared.request.identitySha256
      ) {
        return 'stop';
      }
      prepared = next.value;
    }
    return 'continue';
  };
}

export function executeDurableScreening(
  command: DurableScreeningCommandV3,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRunV3>;
export function executeDurableScreening(
  command: DurableScreeningCommand,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRun>;
export async function executeDurableScreening(
  command: DurableScreeningCommand,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRun | DurableScreeningRunV3> {
  if (
    'schemaVersion' in command.manifest &&
    command.manifest.schemaVersion === 3
  ) {
    return withEvaluationRepository(
      () => getAdmissionV3(command, effects),
      effects,
      (admission, repository, lease) =>
        executeGroupCampaign(admission, repository, lease, effects),
    );
  }
  return withEvaluationRepository(
    () => getAdmission(command, effects),
    effects,
    async (admission, repository, lease): Promise<DurableScreeningRun> => {
      const registered = await registerCampaign(
        repository,
        admission,
        effects,
        lease,
      );
      if (!registered) {
        return { kind: 'refused', reason: 'campaign_refused' };
      }
      const { cases, revision } = registered;
      const process = executeOpportunity(repository, admission, effects, lease);
      for (const work of cases) {
        if (work.row.accepted) {
          continue;
        }
        const step = await process(work);
        if (step === 'stop') {
          break;
        }
        if (step !== 'continue') {
          return { kind: 'refused', reason: step };
        }
      }
      if (
        effects.now() >= Math.min(lease.expiresAtMs, lease.commandDeadlineMs)
      ) {
        return { kind: 'refused', reason: 'time_limit' };
      }
      return {
        kind: 'completed',
        trace: buildDurableTrace(
          admission.command.manifest,
          revision,
          cases.map(({ row }) => row),
        ),
      };
    },
  );
}

export async function withEvaluationRepository<
  A extends
    | Admission
    | NonNullable<Awaited<ReturnType<typeof getAdmissionV3>>>
    | NonNullable<Awaited<ReturnType<typeof admitRanking>>>
    | NonNullable<Awaited<ReturnType<typeof admitDecisions>>>,
  R extends
    DurableScreeningRun | DurableScreeningRunV3 | RankingRun | DecisionsRun,
>(
  getAuthorized: () => Promise<A | null>,
  effects: Pick<DurableScreeningEffects, 'now' | 'utcNow' | 'signal' | 'io'>,
  run: (
    admission: A,
    repository: ScreeningRepository,
    lease: ScreeningLease,
  ) => Promise<R>,
): Promise<R | { kind: 'refused'; reason: string }> {
  let repository: ScreeningRepository | undefined;
  let lease: ScreeningLease | undefined;
  let outcome: R | { kind: 'refused'; reason: string } = {
    kind: 'refused',
    reason: 'evaluation_failed',
  };
  try {
    const admission = await getAuthorized();
    if (!admission) {
      return { kind: 'refused', reason: 'capability_refused' };
    }
    repository = createScreeningRepository(admission.target, effects);
    const capability = admission.capability;
    const { logicalCommandId, commandLimit } = admission.command;
    let commandKey = logicalCommandId;
    if (
      'schemaVersion' in capability &&
      capability.schemaVersion === rankingDecisionsVersion
    ) {
      // The owner fence is shared. Each route keeps a separate command budget
      // when the caller resumes both routes under the same command name.
      commandKey = hashIngestionJson([
        rankingDecisionsVersion,
        logicalCommandId,
      ]);
    } else {
      const allowance = await repository.readAllowance(capability.scopeId);
      if (
        !allowance ||
        ('schemaVersion' in capability &&
        capability.schemaVersion === 'ranking-v1'
          ? allowance.generation !== capability.ledgerGeneration ||
            allowance.scopeId !== capability.scopeId
          : !matchesAllowance(capability, allowance))
      ) {
        return { kind: 'refused', reason: 'quota_unavailable' };
      }
    }
    const acquired = await repository.acquire({
      operationId: randomUUID(),
      ownerToken: randomUUID(),
      logicalCommandId: commandKey,
      commandLimit,
    });
    if (acquired.kind !== 'confirmed') {
      return { kind: 'refused', reason: 'ownership_unavailable' };
    }
    lease = acquired.value;
    outcome = await run(admission, repository, lease);
  } catch {
    outcome = { kind: 'refused', reason: 'evaluation_failed' };
  } finally {
    if (repository) {
      const store = repository;
      try {
        if (lease) {
          const closed = await store.close({
            operationId: randomUUID(),
            lease,
          });
          if (
            closed.kind !== 'confirmed' &&
            !retainsUnrankedDecisionsTrace(outcome)
          ) {
            outcome = { kind: 'refused', reason: 'finalization_unconfirmed' };
          }
        }
        const remaining = lease
          ? Math.min(lease.commandDeadlineMs, lease.expiresAtMs) - effects.now()
          : 1_000;
        const disposing = store.dispose();
        // The disposed repository remains closed if the SDK takes longer to terminate.
        if (remaining > 0) {
          await boundedEffect(
            () => disposing,
            new AbortController().signal,
            Math.min(1_000, remaining),
          );
        } else {
          void disposing.catch(() => undefined);
        }
      } catch {
        if (!retainsUnrankedDecisionsTrace(outcome)) {
          outcome = { kind: 'refused', reason: 'finalization_unconfirmed' };
        }
      }
    }
  }
  return outcome;
}

function retainsUnrankedDecisionsTrace(
  outcome:
    DurableScreeningRun | DurableScreeningRunV3 | RankingRun | DecisionsRun,
) {
  return (
    outcome.kind === 'completed' &&
    'schemaVersion' in outcome.trace &&
    outcome.trace.schemaVersion === rankingDecisionsVersion &&
    outcome.trace.metrics.accepted === 0
  );
}
