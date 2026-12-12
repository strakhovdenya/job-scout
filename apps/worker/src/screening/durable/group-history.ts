import { randomUUID } from 'node:crypto';
import {
  hashIngestionJson,
  prepareScreeningBasis,
  type CandidateProfileV1,
} from '@job-scout/core';
import type {
  ScreeningAttemptIdentityV3,
  ScreeningAttemptV3,
  ScreeningLease,
  ScreeningRepository,
  ScreeningWorkIdentityV3,
} from '@job-scout/firestore';
import type { admittedInputs } from './admission.ts';
import type { DurableScreeningManifestV3 } from './contracts.ts';
import {
  prepareGroup,
  type GroupAdmission,
  type GroupWork,
} from './group-opportunity.ts';

const version = { schemaVersion: 3 } as const;

export async function registerCampaignWork(
  admission: GroupAdmission,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  catalog: NonNullable<Awaited<ReturnType<typeof admittedInputs>>>,
  isCurrent: () => boolean,
): Promise<GroupWork[] | null> {
  const { manifest, logicalCommandId } = admission.command;
  const { capability, target } = admission;
  const cases: GroupWork[] = [];
  for (const { caseId, vacancy } of catalog.inputs.cases) {
    const basis = prepareScreeningBasis(catalog.profile, vacancy);
    if (basis.kind !== 'ok' || !isCurrent()) {
      return null;
    }
    const identity: ScreeningWorkIdentityV3 = {
      ...version,
      caseId,
      campaignId: manifest.campaignId,
      campaignDigest: capability.campaignDigest,
      caseDigest: hashIngestionJson([
        'b1-screening-case-v3',
        basis.value.input,
        basis.value.identity,
      ]),
      basis: basis.value.identity,
    };
    const query = { ...identity, forLogicalCommand: logicalCommandId };
    let current = await repository.readCase(query);
    if (
      target.store.continuity === 'current' &&
      (!current ||
        hashIngestionJson(current.identity) !== hashIngestionJson(identity))
    ) {
      const result = await repository.registerWork({
        ...version,
        operationId: randomUUID(),
        identity,
        lease,
      });
      if (result.kind !== 'confirmed') {
        return null;
      }
      current = await repository.readCase(query);
    }
    if (
      current &&
      hashIngestionJson(current.identity) === hashIngestionJson(identity)
    ) {
      const { commandEligibleAtMs, ...row } = current;
      cases.push({
        identity,
        basis: basis.value,
        row,
        commandEligibleAtMs: commandEligibleAtMs ?? null,
      });
    } else {
      cases.push({
        identity,
        basis: basis.value,
        row: null,
        commandEligibleAtMs: null,
      });
    }
  }
  return cases;
}

export async function recoverHistory(
  repository: ScreeningRepository,
  cases: readonly GroupWork[],
  profile: CandidateProfileV1,
  manifest: DurableScreeningManifestV3,
) {
  const references = new Map<string, { work: GroupWork; position: number }[]>();
  for (const work of cases) {
    for (const { attemptId, position } of work.row?.participations ?? []) {
      const members = references.get(attemptId) ?? [];
      members.push({ work, position });
      references.set(attemptId, members);
    }
  }
  const attempts: ScreeningAttemptV3[] = [];
  const unavailable = new Set<string>();
  for (const [attemptId, members] of references) {
    const ordered = members
      .toSorted((a, b) => a.position - b.position)
      .map(({ work }) => work);
    const physical = prepareGroup(ordered, profile, manifest);
    if (!physical) {
      unavailable.add(attemptId);
      continue;
    }
    const { descriptorDigest, ...group } = physical.group;
    const record = await repository.readAttempt({
      ...version,
      attemptId,
      group,
    });
    if (
      record &&
      hashIngestionJson(record.charge) ===
        hashIngestionJson(physical.prepared.charge) &&
      (!record.identity.group.descriptorDigest ||
        record.identity.group.descriptorDigest === descriptorDigest)
    ) {
      attempts.push(record);
    } else {
      unavailable.add(attemptId);
    }
  }
  for (const work of cases) {
    if (
      work.row?.participations.some(({ attemptId }) =>
        unavailable.has(attemptId),
      )
    ) {
      work.row = null;
    }
  }
  return attempts;
}

export async function readSettledGroup(
  repository: ScreeningRepository,
  selected: readonly GroupWork[],
  logicalCommandId: string,
  binding: ScreeningAttemptIdentityV3,
  attemptById: Map<string, ScreeningAttemptV3>,
): Promise<GroupWork[]> {
  const retryGroup: GroupWork[] = [];
  const attempt = await repository.readAttempt(binding);
  if (attempt) {
    attemptById.set(binding.attemptId, attempt);
  }
  for (const work of selected) {
    const current =
      attempt &&
      (await repository.readCase({
        ...work.identity,
        forLogicalCommand: logicalCommandId,
      }));
    if (!current) {
      work.row = null;
      continue;
    }
    const { commandEligibleAtMs, ...row } = current;
    work.row = row;
    if (typeof commandEligibleAtMs === 'number') {
      retryGroup.push(work);
    }
  }
  return retryGroup;
}
