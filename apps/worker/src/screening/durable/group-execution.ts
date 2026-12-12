import { hashIngestionJson } from '@job-scout/core';
import type { ScreeningLease, ScreeningRepository } from '@job-scout/firestore';
import { admittedInputs, boundedEffect, dispatchWindow } from './admission.ts';
import type {
  DurableOutcome,
  DurableScreeningEffects,
  DurableScreeningRunV3,
} from './contracts.ts';
import {
  readSettledGroup,
  recoverHistory,
  registerCampaignWork,
} from './group-history.ts';
import {
  executeGroupOpportunity,
  type GroupAdmission,
  type GroupWork,
} from './group-opportunity.ts';

const version = { schemaVersion: 3 } as const;

function caseDisposition(work: GroupWork): DurableOutcome {
  const { row } = work;
  if (!row) {
    return 'missing';
  }
  if (row.accepted) {
    return 'accepted';
  }
  if (row.participations.at(-1)?.disposition === 'refused') {
    return 'refused';
  }
  if (work.deferred || row.quotaDeferred || row.nextEligibleAtMs !== null) {
    return 'deferred';
  }
  return row.participations.length ? 'unresolved' : 'pending';
}

export async function executeGroupCampaign(
  admission: GroupAdmission,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRunV3> {
  const { manifest, logicalCommandId } = admission.command;
  const { capability, target } = admission;
  const { signal, now, utcNow } = effects;
  const window = dispatchWindow(admission, lease, effects);
  const { commandCutoff, isCurrent, recheck } = window;
  const targetDigest = hashIngestionJson(target);
  const catalog = await admittedInputs(
    effects,
    Math.min(commandCutoff, now() + 5_000),
    manifest,
  );
  if (!catalog || !isCurrent()) {
    return { kind: 'refused', reason: 'campaign_refused' };
  }

  async function sameStore(deadline: number) {
    try {
      const current = await boundedEffect(
        effects.verifyTarget,
        signal,
        Math.min(5_000, deadline - now()),
      );
      return (
        current !== null &&
        hashIngestionJson(current) === targetDigest &&
        now() < deadline &&
        isCurrent()
      );
    } catch {
      return false;
    }
  }

  const cases = await registerCampaignWork(
    admission,
    repository,
    lease,
    catalog,
    isCurrent,
  );
  if (!cases) {
    return { kind: 'refused', reason: 'campaign_refused' };
  }

  const processed = new Set<string>();
  const knownAttempts = await recoverHistory(
    repository,
    cases,
    catalog.profile,
    manifest,
  );
  const attemptById = new Map(
    knownAttempts.map((attempt) => [attempt.identity.attemptId, attempt]),
  );
  let retryGroup: GroupWork[] = [];
  while (isCurrent()) {
    const selected = retryGroup.length
      ? retryGroup
      : cases
          .filter(
            ({ identity, row, commandEligibleAtMs }) =>
              row &&
              !row.accepted &&
              !processed.has(identity.caseId) &&
              commandEligibleAtMs !== null &&
              commandEligibleAtMs <= utcNow(),
          )
          .slice(0, manifest.groupSize);
    retryGroup = [];
    if (!selected.length) {
      break;
    }
    for (const work of selected) {
      processed.add(work.identity.caseId);
    }
    const result = await executeGroupOpportunity({
      selected,
      profile: catalog.profile,
      admission,
      repository,
      lease,
      effects,
      window,
      sameStore,
    });
    if (result.kind === 'refused') {
      return result;
    }
    if (result.kind === 'stop') {
      break;
    }
    if (result.kind === 'continue') {
      continue;
    }
    if (!isCurrent()) {
      for (const work of selected) {
        work.row = null;
      }
      break;
    }
    retryGroup = await readSettledGroup(
      repository,
      selected,
      logicalCommandId,
      result.binding,
      attemptById,
    );
    if (
      result.receipt.status === 429 ||
      result.receipt.metering.kind === 'contradictory'
    ) {
      break;
    }
  }
  if (
    cases.some(({ row }) => row?.accepted) &&
    (!(await recheck(commandCutoff)) || !(await sameStore(commandCutoff)))
  ) {
    for (const work of cases) {
      if (work.row?.accepted) {
        work.row = null;
      }
    }
  }
  return {
    kind: 'completed',
    trace: {
      ...version,
      mode: capability.mode,
      manifest,
      campaignDigest: capability.campaignDigest,
      revision: catalog.inputs.revision,
      cases: cases.map((work) => ({
        caseId: work.identity.caseId,
        disposition: caseDisposition(work),
        work: work.row,
      })),
      attempts: [...attemptById.values()],
    },
  };
}
