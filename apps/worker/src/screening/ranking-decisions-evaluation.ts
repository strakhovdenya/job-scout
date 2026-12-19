import { randomUUID, X509Certificate } from 'node:crypto';
import {
  prepareRankingDecisionsAttemptV1,
  type runRankingDecisionsAttemptV1,
} from '@job-scout/agent';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
  prepareRankingDecisionsInputV1,
  rankingDecisionsReceiptSchema,
  rankingDecisionsVersion,
  settleScreeningMeter,
  type RankingDecisionsIdentity,
} from '@job-scout/core';
import type {
  DecisionsCaseReadback,
  ScreeningLease,
  ScreeningRepository,
} from '@job-scout/firestore';
import { z } from 'zod';
import { boundedEffect, workCutoff } from './durable/admission.ts';
import { decisionsEvaluationInputsSchema } from './evaluation-catalog-contracts.ts';
import {
  decisionsCapabilitySchema,
  decisionsCommandSchema,
  type DecisionsEffects,
} from './ranking-evaluation-contracts.ts';
import { summarize } from './ranking-trace.ts';
import { executeDecisionsOpportunity } from './ranking-decisions-opportunity.ts';

const refused = { kind: 'refused', reason: 'capability_refused' } as const;
const bundle = z.strictObject({
  profile: candidateProfileSchema,
  inputs: decisionsEvaluationInputsSchema,
});

export async function admitDecisions(
  command: unknown,
  effects: DecisionsEffects,
) {
  const parsed = decisionsCommandSchema.safeParse(command);
  if (!parsed.success || effects.signal.aborted) {
    return null;
  }
  const { manifest, commandLimit } = parsed.data;
  const { port, ca } = effects.offlineTransport;
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    typeof ca !== 'string' ||
    ca.length > 32_768 ||
    !new X509Certificate(ca).ca ||
    commandLimit.completionTokens !== 0 ||
    commandLimit.combinedTokens !== commandLimit.inputTokens
  ) {
    return null;
  }
  const capability = decisionsCapabilitySchema.safeParse(
    await boundedEffect(effects.verifyCapability, effects.signal),
  );
  if (
    !capability.success ||
    capability.data.campaignId !== manifest.campaignId ||
    capability.data.datasetId !== manifest.datasetId ||
    hashIngestionJson(capability.data.profile) !==
      hashIngestionJson(manifest.profile) ||
    capability.data.campaignDigest !==
      hashIngestionJson([rankingDecisionsVersion, manifest])
  ) {
    return null;
  }
  const beganAt = effects.now();
  const beganUtc = effects.utcNow();
  const isCurrent = () => {
    const utc = effects.utcNow();
    return (
      Number.isFinite(beganAt) &&
      !effects.signal.aborted &&
      effects.now() >= beganAt &&
      Number.isSafeInteger(utc) &&
      utc >= beganUtc &&
      utc >= capability.data.validFromMs &&
      utc < capability.data.expiresAtMs
    );
  };
  if (!isCurrent()) {
    return null;
  }
  const target = await boundedEffect(effects.verifyTarget, effects.signal);
  if (
    target?.role !== 'evaluation' ||
    target.config.providerMode !== 'offline' ||
    target.datasetId !== manifest.datasetId ||
    !isCurrent()
  ) {
    return null;
  }
  return {
    command: parsed.data,
    capability: capability.data,
    target,
    isCurrent,
  };
}

type Admission = NonNullable<Awaited<ReturnType<typeof admitDecisions>>>;
type Response = Awaited<ReturnType<typeof runRankingDecisionsAttemptV1>>;
type StoredAttempt = DecisionsCaseReadback['attempts'][number];
function traceAttempt(
  caseId: string,
  attempt: StoredAttempt,
  row: DecisionsCaseReadback,
) {
  const {
    id,
    ordinal,
    state,
    charge,
    logicalCommandId,
    request,
    receipt,
    metering,
  } = attempt;
  const entry = row.participations[ordinal - 1];
  const result = entry?.disposition === 'accepted' ? row.accepted : null;
  return {
    caseId,
    attemptId: id,
    ordinal,
    state,
    charge,
    logicalCommandId,
    request,
    receipt: receipt ?? null,
    metering: metering ?? null,
    responseSha256: receipt?.receiptDigest ?? null,
    observation: entry?.observation
      ? {
          ...entry.observation,
          result,
        }
      : null,
  };
}
type TraceAttempt = Omit<ReturnType<typeof traceAttempt>, 'state'> & {
  state: StoredAttempt['state'] | 'uncertain';
};

function unconfirmed(
  caseId: string,
  attemptId: string,
  row: DecisionsCaseReadback,
  logicalCommandId: string,
  prepared: Extract<
    ReturnType<typeof prepareRankingDecisionsAttemptV1>,
    { kind: 'ok' }
  >['value'],
  response: Response | null,
): TraceAttempt {
  const receipt =
    rankingDecisionsReceiptSchema.safeParse(response?.receipt).data ?? null;
  const observed = response?.observation;
  return {
    caseId,
    attemptId,
    ordinal: row.participations.length + 1,
    state: 'uncertain',
    charge: prepared.charge,
    request: prepared.request,
    logicalCommandId,
    receipt,
    observation: observed ? { ...observed, result: null } : null,
    responseSha256: receipt?.receiptDigest ?? null,
    metering: receipt
      ? {
          ...settleScreeningMeter(
            prepared.charge,
            receipt.metering,
            receipt.delivery,
            false,
          ),
          unrepresentable: receipt.metering.unrepresentable,
        }
      : null,
  };
}

export async function executeDecisionsCampaign(
  admission: Admission,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  effects: DecisionsEffects,
) {
  const { manifest } = admission.command;
  const cutoff = workCutoff(lease);
  const input = bundle.safeParse(
    await boundedEffect(
      () => effects.readInputs(cutoff),
      effects.signal,
      cutoff - effects.now(),
    ),
  );
  if (
    !input.success ||
    hashIngestionJson(input.data.inputs) !== manifest.inputDigest
  ) {
    return { kind: 'refused', reason: 'invalid_catalog' } as const;
  }
  const profile = getCandidateProfileIdentity(input.data.profile);
  if (
    profile.kind !== 'ok' ||
    profile.value.sha256 !== manifest.profileDigest ||
    Date.parse(input.data.inputs.asOf) > effects.utcNow()
  ) {
    return refused;
  }
  const capabilityDigest = hashIngestionJson(admission.capability);
  const targetDigest = hashIngestionJson(admission.target);
  const { meterBinding } = admission.capability;
  const attempts: TraceAttempt[] = [];
  const cases = [];
  const sent = new Set<string>();
  for (const { caseId, vacancy } of input.data.inputs.cases) {
    const unranked = (reason: string) => ({
      caseId,
      disposition: 'unranked' as const,
      reason,
      firstAttemptId: null,
      acceptedAttemptId: null,
    });
    const expiresAt = vacancy.observation.expiresAt;
    const current = () =>
      admission.isCurrent() &&
      effects.now() < cutoff &&
      (expiresAt === null || effects.utcNow() < Date.parse(expiresAt));
    if (!current()) {
      cases.push(unranked('deferred'));
      continue;
    }
    const source = prepareRankingDecisionsInputV1(input.data.profile, {
      ...vacancy,
      caseId,
      datasetId: manifest.datasetId,
      campaignId: manifest.campaignId,
    });
    if (source.kind !== 'ok') {
      cases.push(unranked('deferred'));
      continue;
    }
    const prepared = prepareRankingDecisionsAttemptV1(
      source.value,
      manifest.profile,
      meterBinding.providerProjectId,
    );
    if (prepared.kind !== 'ok') {
      cases.push(unranked('deferred'));
      continue;
    }
    const { projectionVersion: _projection, ...localIdentity } =
      source.value.identity;
    const identity: RankingDecisionsIdentity = {
      ...localIdentity,
      ...manifest.pins,
      ...meterBinding,
    };
    const verify = async (deadline: number) => {
      if (!current()) {
        return false;
      }
      try {
        const remaining = () => Math.min(5_000, deadline - effects.now());
        const capability = decisionsCapabilitySchema.safeParse(
          await boundedEffect(
            effects.verifyCapability,
            effects.signal,
            remaining(),
          ),
        );
        if (
          !capability.success ||
          hashIngestionJson(capability.data) !== capabilityDigest
        ) {
          return false;
        }
        const target = await boundedEffect(
          effects.verifyTarget,
          effects.signal,
          remaining(),
        );
        return (
          !!target &&
          hashIngestionJson(target) === targetDigest &&
          (await boundedEffect(
            () => effects.verifyApplicability(identity),
            effects.signal,
            remaining(),
          )) &&
          current() &&
          effects.now() < deadline
        );
      } catch {
        return false;
      }
    };
    if (!(await verify(cutoff))) {
      cases.push(unranked('stale_analysis'));
      continue;
    }
    const read = {
      schemaVersion: rankingDecisionsVersion,
      identity,
      forLogicalCommand: lease.logicalCommandId,
    } as const;
    let row = await repository.readCase(read);
    if (!row) {
      const registration = await repository.registerWork({
        schemaVersion: rankingDecisionsVersion,
        identity,
        lease,
        operationId: randomUUID(),
        rankingInputText: source.value.rankingInputText,
        spanMap: source.value.spanMap,
      });
      if (registration.kind === 'confirmed') {
        row = await repository.readCase(read);
      }
      if (!row) {
        cases.push(
          unranked(
            registration.kind === 'refused' ? 'deferred' : 'ambiguous_write',
          ),
        );
        continue;
      }
    }
    const reused = row.accepted !== null;
    let reason = 'pending';
    let nextEligibleAtMs: number | undefined;
    let uncertain: TraceAttempt | undefined;
    for (let count = 0; count < 2 && !row.accepted; count += 1) {
      const outcome = await executeDecisionsOpportunity(
        identity,
        prepared.value,
        row,
        admission.capability,
        repository,
        lease,
        effects,
        { cutoff, current, verify },
      );
      if ('reason' in outcome) {
        reason = outcome.reason;
        nextEligibleAtMs = outcome.nextEligibleAtMs;
        if (outcome.attemptId) {
          sent.add(outcome.attemptId);
          uncertain = unconfirmed(
            caseId,
            outcome.attemptId,
            row,
            lease.logicalCommandId,
            prepared.value,
            outcome.response ?? null,
          );
        }
        break;
      }
      sent.add(outcome.attemptId);
      const verified = await repository.readCase(read);
      if (!verified) {
        reason = 'ambiguous_write';
        uncertain = unconfirmed(
          caseId,
          outcome.attemptId,
          row,
          lease.logicalCommandId,
          prepared.value,
          outcome.response,
        );
        break;
      }
      row = verified;
      const receipt = outcome.response.receipt;
      const status = 'status' in receipt ? receipt.status : undefined;
      if (
        status === 429 &&
        row.nextEligibleAtMs !== null &&
        row.nextEligibleAtMs < outcome.allowanceUntilMs
      ) {
        nextEligibleAtMs = row.nextEligibleAtMs;
      }
      if (receipt.disposition === 'refused') {
        reason = 'refused';
      } else if (receipt.disposition === 'completed') {
        reason = 'invalid_response';
      } else if (status === 429) {
        reason = 'deferred';
      } else {
        reason = 'unavailable_ai';
      }
      if (row.accepted || row.eligibleAtMs === null || status === 429) {
        break;
      }
    }
    const history: TraceAttempt[] = row.attempts.map((attempt) =>
      traceAttempt(caseId, attempt, row),
    );
    if (uncertain) {
      const { attemptId: uncertainId } = uncertain;
      const index = history.findIndex(
        ({ attemptId }) => attemptId === uncertainId,
      );
      if (index >= 0) {
        history[index] = uncertain;
      } else {
        history.push(uncertain);
      }
    }
    attempts.push(...history);
    const first = history.find(({ receipt, state }) =>
      receipt ? receipt.delivery !== 'unsent' : state === 'uncertain',
    );
    const evidence = {
      firstAttemptId: first?.attemptId ?? null,
      firstObservation: first?.observation ?? null,
    };
    const final = row.participations.at(-1);
    if (row.accepted && final && (await verify(cutoff))) {
      cases.push({
        caseId,
        ...evidence,
        disposition: 'ranked' as const,
        result: row.accepted,
        acceptedAttemptId: final.attemptId,
        reused,
      });
    } else {
      cases.push({
        ...unranked(row.accepted ? 'stale_analysis' : reason),
        ...evidence,
        ...(nextEligibleAtMs === undefined ? {} : { nextEligibleAtMs }),
      });
    }
  }
  const accepted = cases.filter(
    ({ disposition }) => disposition === 'ranked',
  ).length;
  return {
    kind: 'completed',
    trace: {
      schemaVersion: rankingDecisionsVersion,
      mode: 'controlled_offline',
      campaignDigest: admission.capability.campaignDigest,
      configurationDigest: hashIngestionJson([
        manifest.profile,
        manifest.pins,
        manifest.profileDigest,
        meterBinding,
      ]),
      metrics: summarize(attempts, sent, accepted, cases.length),
      attempts,
      cases,
    },
  } as const;
}

export type DecisionsRun =
  | Awaited<ReturnType<typeof executeDecisionsCampaign>>
  | { kind: 'refused'; reason: string };
