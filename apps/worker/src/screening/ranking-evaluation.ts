import { randomUUID, X509Certificate } from 'node:crypto';
import {
  prepareGroqRankingAttemptV1,
  reconstructRankingRequestV1,
} from '@job-scout/agent';
import {
  addScreeningCharge,
  candidateProfileSchema,
  completeScreeningCharge,
  emptyScreeningCharge,
  getCandidateProfileIdentity,
  hashIngestionJson,
  prepareRankingInputV1,
  rankingPins,
  rankingVersion,
  type RankingAnalysisIdentityV1,
} from '@job-scout/core';
import type {
  RankingCaseReadback,
  ScreeningLease,
  ScreeningRepository,
} from '@job-scout/firestore';
import { z } from 'zod';
import { boundedEffect, workCutoff } from './durable/admission.ts';
import { rankingEvaluationInputsSchema } from './evaluation-catalog-contracts.ts';
import {
  rankingCapabilitySchema,
  rankingCommandSchema,
  type RankingEffects,
} from './ranking-evaluation-contracts.ts';
import {
  executeRankingOpportunity,
  type RankingWindow,
  type UnrankedReason,
} from './ranking-opportunity.ts';

const inputBundle = z.strictObject({
  profile: candidateProfileSchema,
  inputs: rankingEvaluationInputsSchema,
});
const refused = { kind: 'refused', reason: 'capability_refused' } as const;

export async function admitRanking(command: unknown, effects: RankingEffects) {
  const parsed = rankingCommandSchema.safeParse(command);
  if (!parsed.success || effects.signal.aborted) {
    return null;
  }
  const { manifest } = parsed.data;
  const offline = effects.offlineTransport;
  if (
    !Number.isInteger(offline.port) ||
    offline.port < 1 ||
    offline.port > 65_535 ||
    offline.ca.length > 32_768 ||
    !new X509Certificate(offline.ca).ca
  ) {
    return null;
  }
  const capability = rankingCapabilitySchema.safeParse(
    await boundedEffect(effects.verifyCapability, effects.signal),
  );
  if (
    !capability.success ||
    capability.data.campaignId !== manifest.campaignId ||
    capability.data.datasetId !== manifest.datasetId ||
    hashIngestionJson(capability.data.profile) !==
      hashIngestionJson(manifest.profile) ||
    capability.data.campaignDigest !==
      hashIngestionJson(['ranking-controlled-evaluation-v1', manifest])
  ) {
    return null;
  }
  const startedAt = effects.now();
  const startedUtc = effects.utcNow();
  const isCurrent = () => {
    const utc = effects.utcNow();
    return (
      Number.isFinite(startedAt) &&
      !effects.signal.aborted &&
      effects.now() >= startedAt &&
      Number.isSafeInteger(utc) &&
      utc >= startedUtc &&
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

type Admission = NonNullable<Awaited<ReturnType<typeof admitRanking>>>;

function evaluationWindow(
  admission: Admission,
  lease: ScreeningLease,
  effects: RankingEffects,
): RankingWindow {
  const cutoff = workCutoff(lease);
  const capabilityDigest = hashIngestionJson(admission.capability);
  const storeDigest = hashIngestionJson(admission.target);
  const current = () => admission.isCurrent() && effects.now() < cutoff;
  return {
    cutoff,
    current,
    async verify(identity, deadline) {
      if (!current() || effects.now() >= deadline) {
        return false;
      }
      try {
        const remaining = () => Math.min(5_000, deadline - effects.now());
        const capability = rankingCapabilitySchema.safeParse(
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
          hashIngestionJson(target) === storeDigest &&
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
    },
  };
}

function verifiedJournal(row: RankingCaseReadback | null) {
  if (!row) {
    return null;
  }
  const witness = hashIngestionJson(
    reconstructRankingRequestV1(row.rankingInputText),
  );
  return row.attempts.every(
    ({ request }) => hashIngestionJson(request) === witness,
  )
    ? row
    : null;
}

function projectAttempts(row: RankingCaseReadback, caseId: string) {
  return row.attempts.map(
    ({
      id,
      ordinal,
      state,
      charge,
      logicalCommandId,
      request,
      receipt,
      metering,
    }) => {
      const observed = row.participations[ordinal - 1]?.observation;
      const accepted = row.accepted?.attemptId === id;
      const result =
        accepted && observed?.reason !== undefined && observed.rawScore !== null
          ? {
              id: 'p1' as const,
              score: observed.rawScore,
              reason: observed.reason,
            }
          : null;
      return {
        caseId,
        attemptId: id,
        ordinal,
        state,
        charge,
        logicalCommandId,
        request,
        responseSha256: receipt?.receiptDigest ?? null,
        receipt: receipt ?? null,
        metering: metering ?? null,
        observation: observed ? { ...observed, result } : null,
      };
    },
  );
}

type TraceAttempt = ReturnType<typeof projectAttempts>[number];

function summarize(
  attempts: readonly TraceAttempt[],
  sent: ReadonlySet<string>,
  accepted: number,
  caseCount: number,
) {
  let observedStarts = 0;
  let possibleStarts = 0;
  let additionalAttempts = 0;
  let known = emptyScreeningCharge;
  let conservative = emptyScreeningCharge;
  for (const attempt of attempts) {
    if (
      !sent.has(attempt.attemptId) ||
      attempt.receipt?.delivery === 'unsent'
    ) {
      continue;
    }
    possibleStarts += 1;
    if (attempt.receipt?.observedStart) {
      observedStarts += 1;
    }
    if (attempt.ordinal > 1) {
      additionalAttempts += 1;
    }
    known = addScreeningCharge(
      known,
      completeScreeningCharge(
        attempt.receipt?.metering.exact ?? null,
        emptyScreeningCharge,
      ),
    );
    conservative = addScreeningCharge(
      conservative,
      completeScreeningCharge(
        attempt.metering?.effectiveDebit ?? null,
        attempt.charge,
      ),
    );
  }
  return {
    observedStarts,
    possibleStarts,
    additionalAttempts,
    accepted,
    incomplete: caseCount - accepted,
    known,
    conservative,
  };
}

function statusOf(attempt: TraceAttempt | undefined): UnrankedReason {
  if (!attempt?.receipt) {
    return 'pending';
  }
  if (attempt.receipt.status === 429) {
    return 'deferred';
  }
  if (attempt.receipt.disposition === 'refused') {
    return 'refused';
  }
  if (attempt.receipt.disposition === 'timeout') {
    return 'timeout';
  }
  if (
    attempt.observation?.disposition === 'invalid_response' ||
    attempt.receipt.disposition === 'completed' ||
    attempt.receipt.disposition === 'generation_failed'
  ) {
    return 'invalid_response';
  }
  return 'unavailable_ai';
}

export async function executeRankingCampaign(
  admission: Admission,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  effects: RankingEffects,
) {
  const { manifest } = admission.command;
  const window = evaluationWindow(admission, lease, effects);
  const input = inputBundle.safeParse(
    await boundedEffect(
      () => effects.readInputs(window.cutoff),
      effects.signal,
      window.cutoff - effects.now(),
    ),
  );
  if (
    !input.success ||
    hashIngestionJson(input.data.inputs) !== manifest.inputDigest
  ) {
    return { kind: 'refused', reason: 'invalid_catalog' } as const;
  }
  const profileIdentity = getCandidateProfileIdentity(input.data.profile);
  if (
    profileIdentity.kind !== 'ok' ||
    profileIdentity.value.sha256 !== manifest.profileDigest ||
    Date.parse(input.data.inputs.asOf) > effects.utcNow()
  ) {
    return refused;
  }
  const attempts: TraceAttempt[] = [];
  const cases = [];
  const sent = new Set<string>();
  for (const { caseId, vacancy } of input.data.inputs.cases) {
    const unranked = (reason: UnrankedReason) => ({
      caseId,
      disposition: 'unranked' as const,
      reason,
    });
    if (!window.current()) {
      cases.push(unranked('deferred'));
      continue;
    }
    const expiresAt = vacancy.observation.expiresAt;
    if (expiresAt !== null && Date.parse(expiresAt) <= effects.utcNow()) {
      cases.push(unranked('stale_analysis'));
      continue;
    }
    const preparedInput = prepareRankingInputV1(input.data.profile, {
      ...vacancy,
      caseId,
      datasetId: manifest.datasetId,
      campaignId: manifest.campaignId,
    });
    if (preparedInput.kind !== 'ok') {
      cases.push(unranked('deferred'));
      continue;
    }
    const prepared = prepareGroqRankingAttemptV1(
      preparedInput.value,
      manifest.profile,
    );
    if (prepared.kind !== 'ok') {
      cases.push(unranked('deferred'));
      continue;
    }
    const request = {
      captureSha256: prepared.value.captureSha256,
      captureBytes: prepared.value.captureBytes,
      bodySha256: prepared.value.request.bodySha256,
      bodyBytes: prepared.value.request.bodyBytes,
      descriptorSha256: prepared.value.request.identitySha256,
    };
    const identity: RankingAnalysisIdentityV1 = {
      ...preparedInput.value.identity,
      instructionVersion: rankingPins.instruction,
      instructionSha256: rankingPins.instructionSha256,
      wireVersion: rankingPins.wire,
      serializerVersion: rankingPins.serializer,
      verifierVersion: rankingPins.verifier,
      compatibilityVersion: rankingPins.compatibility,
      descriptorSha256: request.descriptorSha256,
    };
    if (!(await window.verify(identity, window.cutoff))) {
      cases.push(unranked('stale_analysis'));
      continue;
    }
    const read = {
      schemaVersion: rankingVersion,
      identity,
      forLogicalCommand: lease.logicalCommandId,
    } as const;
    let row = verifiedJournal(await repository.readCase(read));
    if (!row) {
      const registered = await repository.registerWork({
        schemaVersion: rankingVersion,
        identity,
        lease,
        operationId: randomUUID(),
        rankingInputText: preparedInput.value.rankingInputText,
      });
      if (registered.kind === 'confirmed') {
        row = verifiedJournal(await repository.readCase(read));
      }
      if (!row) {
        cases.push(
          unranked(
            registered.kind === 'refused' ? 'deferred' : 'ambiguous_write',
          ),
        );
        continue;
      }
    }
    const reused = !!row.accepted;
    let reason: UnrankedReason | undefined;
    let nextEligibleAtMs: number | undefined;
    const applicableWindow = {
      ...window,
      verify: (subject: RankingAnalysisIdentityV1, deadline: number) => {
        if (expiresAt !== null && Date.parse(expiresAt) <= effects.utcNow()) {
          return Promise.resolve(false);
        }
        return window.verify(subject, deadline);
      },
    };
    let currentPreparation = prepared.value;
    for (let count = 0; count < 2 && !row.accepted; count += 1) {
      const outcome = await executeRankingOpportunity(
        { identity, request, prepared: currentPreparation, row },
        admission.capability,
        repository,
        lease,
        effects,
        applicableWindow,
      );
      if ('reason' in outcome) {
        reason = outcome.reason;
        nextEligibleAtMs = outcome.nextEligibleAtMs;
        break;
      }
      sent.add(outcome.attemptId);
      const verified = verifiedJournal(await repository.readCase(read));
      if (!verified) {
        reason = 'ambiguous_write';
        break;
      }
      row = verified;
      if (
        row.accepted ||
        row.eligibleAtMs === null ||
        outcome.receipt.status === 429 ||
        count > 0
      ) {
        break;
      }
      const retry = prepareGroqRankingAttemptV1(
        preparedInput.value,
        manifest.profile,
      );
      if (
        retry.kind !== 'ok' ||
        retry.value.request.identitySha256 !== request.descriptorSha256
      ) {
        break;
      }
      currentPreparation = retry.value;
    }
    const history = projectAttempts(row, caseId);
    attempts.push(...history);
    const first = history.find(
      ({ receipt }) => receipt !== null && receipt.delivery !== 'unsent',
    );
    const final = history.find(
      ({ attemptId }) => attemptId === row.accepted?.attemptId,
    );
    const evidence = {
      firstAttemptId: first?.attemptId ?? null,
      firstObservation:
        first?.observation ??
        (first?.receipt ? { disposition: first.receipt.disposition } : null),
      finalObservation: final?.observation ?? null,
    };
    if (
      final?.observation?.result &&
      (await applicableWindow.verify(identity, window.cutoff))
    ) {
      cases.push({
        ...evidence,
        caseId,
        disposition: 'ranked' as const,
        result: final.observation.result,
        reused,
        acceptedAttemptId: final.attemptId,
      });
    } else {
      const latest = history.at(-1);
      const due =
        nextEligibleAtMs ??
        (latest?.receipt?.status === 429
          ? (row.nextEligibleAtMs ?? undefined)
          : undefined);
      cases.push({
        ...evidence,
        ...unranked(final ? 'stale_analysis' : (reason ?? statusOf(latest))),
        acceptedAttemptId: null,
        ...(due === undefined ? {} : { nextEligibleAtMs: due }),
      });
    }
  }
  const accepted = cases.filter(
    ({ disposition }) => disposition === 'ranked',
  ).length;
  return {
    kind: 'completed',
    trace: {
      schemaVersion: rankingVersion,
      mode: 'controlled_offline',
      campaignDigest: admission.capability.campaignDigest,
      configurationDigest: hashIngestionJson([
        manifest.profile,
        manifest.pins,
        manifest.profileDigest,
      ]),
      metrics: summarize(attempts, sent, accepted, cases.length),
      attempts,
      cases,
    },
  } as const;
}

export type RankingRun =
  | Awaited<ReturnType<typeof executeRankingCampaign>>
  | { kind: 'refused'; reason: string };
