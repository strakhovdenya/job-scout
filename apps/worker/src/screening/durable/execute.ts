import { randomUUID } from 'node:crypto';
import {
  prepareGroqScreeningAttempt,
  runGroqScreeningAttempt,
  type GroqOfflineTransport,
  type GroqScreeningResult,
  type PreparedGroqScreeningAttempt,
} from '@job-scout/agent';
import {
  hashIngestionJson,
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
  capabilitySchema,
  durableCampaignDigest,
  getAdmission,
} from './admission.ts';
import { buildDurableTrace } from './trace.ts';
import type {
  DurableScreeningCommand,
  DurableScreeningEffects,
  DurableScreeningRun,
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
    rawOutcome,
    retryAfterMs,
    observedStart,
    receiptDigest,
  } = result;
  const evidence = {
    delivery,
    usage,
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
  const catalog = await admittedInputs(effects);
  if (!catalog) {
    return null;
  }
  const { manifest } = admission.command;
  const cases: Work[] = [];
  for (const { caseId, vacancy } of catalog.inputs.cases) {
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
      campaignDigest: durableCampaignDigest(
        manifest,
        prepared.value.instructionVersion,
      ),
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
  offlineTransport: GroqOfflineTransport,
  lease: ScreeningLease,
) {
  const { capability } = admission;
  const capabilityDigest = hashIngestionJson(capability);
  const { signal, now, utcNow } = effects;
  const commandCutoff = Math.min(
    lease.expiresAtMs,
    lease.commandDeadlineMs - 5_000,
  );
  let credential: string | undefined;

  function isCurrent() {
    return admission.isCurrent() && now() < commandCutoff;
  }

  async function recheck() {
    if (!isCurrent()) {
      return false;
    }
    const current = capabilitySchema.safeParse(
      await boundedEffect(
        effects.verifyCapability,
        signal,
        Math.min(5_000, commandCutoff - now()),
      ),
    );
    return (
      current.success &&
      hashIngestionJson(current.data) === capabilityDigest &&
      isCurrent()
    );
  }

  async function pace(delay: number) {
    if (
      delay < 0 ||
      delay > 1_000 ||
      now() + delay >= commandCutoff ||
      !isCurrent()
    ) {
      return false;
    }
    if (delay > 0) {
      await boundedEffect(
        () => effects.wait(delay, signal),
        signal,
        Math.min(5_000, commandCutoff - now()),
      );
    }
    return isCurrent();
  }

  return async function process(work: Work): Promise<'continue' | 'stop'> {
    const { basis, identity } = work;
    let prepared = work.prepared;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!isCurrent()) {
        return 'stop';
      }
      const balance = await repository.readAllowance(capability.scopeId);
      if (balance?.generation !== capability.ledgerGeneration) {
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
      });
      if (claim.kind !== 'confirmed') {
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
      if (!(await recheck())) {
        return 'stop';
      }
      credential ??= await boundedEffect(
        effects.loadCredential,
        signal,
        Math.min(5_000, executionDeadlineMs - now()),
      );
      const attemptState = { authorized: false };
      const result = await runGroqScreeningAttempt(prepared, {
        basis,
        signal,
        now,
        executionDeadlineMs,
        cleanupDeadlineMs: Math.min(commandCutoff, executionDeadlineMs + 500),
        credential,
        offlineTransport,
        async authorizeAndStart(start) {
          if (now() >= executionDeadlineMs || !(await recheck())) {
            return;
          }
          const permission = await repository.markDispatchAuthorized({
            operationId: op + '-authorize',
            lease,
            identity,
            attemptId: claim.value.id,
          });
          if (permission.kind !== 'confirmed') {
            return;
          }
          attemptState.authorized = true;
          if (
            !(await recheck()) ||
            !(await repository.confirmDispatch({
              lease,
              identity,
              attemptId: claim.value.id,
              scopeId: capability.scopeId,
              ledgerGeneration: capability.ledgerGeneration,
            }))
          ) {
            return;
          }
          start({
            signal,
            expiresAtMs: Math.min(
              executionDeadlineMs,
              permission.value.authorizationUntilMs ?? 0,
            ),
            isCurrent,
          });
        },
      });
      if (!attemptState.authorized) {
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
      });
      if (recorded.kind !== 'confirmed') {
        return 'stop';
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

export async function executeDurableScreening(
  command: DurableScreeningCommand,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRun> {
  let repository: ScreeningRepository | undefined;
  let lease: ScreeningLease | undefined;
  let outcome: DurableScreeningRun;
  try {
    const admission = await getAdmission(command, effects);
    if (!admission || !effects.offlineTransport) {
      return { kind: 'refused', reason: 'capability_refused' };
    }
    repository = createScreeningRepository(admission.target, effects);
    const allowance = await repository.readAllowance(
      admission.capability.scopeId,
    );
    if (allowance?.generation !== admission.capability.ledgerGeneration) {
      return { kind: 'refused', reason: 'quota_unavailable' };
    }
    const acquired = await repository.acquire({
      operationId: randomUUID(),
      ownerToken: randomUUID(),
      logicalCommandId: admission.command.logicalCommandId,
      commandLimit: admission.command.commandLimit,
    });
    if (acquired.kind !== 'confirmed') {
      return { kind: 'refused', reason: 'ownership_unavailable' };
    }
    lease = acquired.value;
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
    const process = executeOpportunity(
      repository,
      admission,
      effects,
      effects.offlineTransport,
      lease,
    );
    for (const work of cases) {
      if (!work.row.accepted && (await process(work)) === 'stop') {
        break;
      }
    }
    outcome = {
      kind: 'completed',
      trace: buildDurableTrace(
        admission.command.manifest,
        revision,
        cases.map(({ row }) => row),
      ),
    };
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
          if (closed.kind !== 'confirmed') {
            outcome = { kind: 'refused', reason: 'finalization_unconfirmed' };
          }
        }
        const remaining = lease
          ? lease.commandDeadlineMs - effects.now()
          : 1_000;
        const disposing = store.dispose();
        // The disposed repository remains closed if the SDK takes longer to terminate.
        await boundedEffect(
          () => disposing,
          new AbortController().signal,
          Math.min(1_000, Math.max(1, remaining)),
        );
      } catch {
        outcome = { kind: 'refused', reason: 'finalization_unconfirmed' };
      }
    }
  }
  return outcome;
}
