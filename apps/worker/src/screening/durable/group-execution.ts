import { randomUUID } from 'node:crypto';
import {
  prepareGroqScreeningAttemptV3,
  runGroqScreeningAttemptV3,
} from '@job-scout/agent';
import {
  hashIngestionJson,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  type CandidateProfileV1,
  type ScreeningBasisV1,
} from '@job-scout/core';
import type {
  ScreeningAttemptIdentityV3,
  ScreeningAttemptV3,
  ScreeningGroupV3,
  ScreeningLease,
  ScreeningRepository,
  ScreeningWorkIdentityV3,
  ScreeningWorkRowV3,
} from '@job-scout/firestore';
import {
  admittedInputs,
  boundedEffect,
  dispatchWindow,
  matchesAllowance,
  type getAdmissionV3,
} from './admission.ts';
import type {
  DurableOutcome,
  DurableScreeningEffects,
  DurableScreeningManifestV3,
  DurableScreeningRunV3,
} from './contracts.ts';

type Admission = NonNullable<Awaited<ReturnType<typeof getAdmissionV3>>>;
const version = { schemaVersion: 3 } as const;

interface Work {
  readonly identity: ScreeningWorkIdentityV3;
  readonly basis: ScreeningBasisV1;
  row: ScreeningWorkRowV3 | null;
  readonly commandEligibleAtMs: number | null;
  deferred?: true;
}

function prepareGroup(
  cases: readonly Work[],
  profile: CandidateProfileV1,
  manifest: DurableScreeningManifestV3,
) {
  const context = prepareScreeningContextV3(
    profile,
    cases.map(({ basis }) => basis),
  );
  if (context.kind !== 'ok') {
    return null;
  }
  const prepared = prepareGroqScreeningAttemptV3(
    context.value,
    manifest.profile,
  );
  if (prepared.kind !== 'ok') {
    return null;
  }
  const { capture } = prepared.value;
  const group: ScreeningGroupV3 = {
    members: cases.map(({ identity }, position) => ({
      identity,
      position,
      localId: 'p' + String(position + 1),
    })),
    requestDigest: capture.requestHash,
    bodyDigest: capture.bodyHash,
    captureDigest: capture.captureHash,
    descriptorDigest: prepared.value.request.identitySha256,
  };
  return { prepared: prepared.value, group };
}

function caseDisposition(work: Work): DurableOutcome {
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

async function recoverHistory(
  repository: ScreeningRepository,
  cases: readonly Work[],
  profile: CandidateProfileV1,
  manifest: DurableScreeningManifestV3,
) {
  const references = new Map<string, { work: Work; position: number }[]>();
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

export async function executeGroupCampaign(
  admission: Admission,
  repository: ScreeningRepository,
  lease: ScreeningLease,
  effects: DurableScreeningEffects,
): Promise<DurableScreeningRunV3> {
  const { manifest, logicalCommandId } = admission.command;
  const { capability, target } = admission;
  const { signal, now, utcNow } = effects;
  const { commandCutoff, getCredential, isCurrent, recheck, pace } =
    dispatchWindow(admission, lease, effects);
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

  const cases: Work[] = [];
  for (const { caseId, vacancy } of catalog.inputs.cases) {
    const basis = prepareScreeningBasis(catalog.profile, vacancy);
    if (basis.kind !== 'ok' || !isCurrent()) {
      return { kind: 'refused', reason: 'campaign_refused' };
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
        return { kind: 'refused', reason: 'campaign_refused' };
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
  let retryGroup: Work[] = [];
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
    const physical = prepareGroup(selected, catalog.profile, manifest);
    if (!physical) {
      for (const work of selected) {
        work.deferred = true;
      }
      continue;
    }
    const balance = await repository.readAllowance(capability.scopeId);
    if (!balance || !matchesAllowance(capability, balance)) {
      break;
    }
    const nextEligibleAtMs = Math.max(
      balance.nextEligibleAtMs,
      ...selected.map(({ row }) => row?.nextEligibleAtMs ?? 0),
    );
    const delay = Math.max(0, nextEligibleAtMs - utcNow());
    if (!(await pace(delay))) {
      break;
    }
    const utc = utcNow();
    const deadline = Math.min(
      commandCutoff,
      now() + 30_000,
      now() + capability.expiresAtMs - utc,
      ...balance.meters.map(({ endsAtMs }) => now() + endsAtMs - utc),
    );
    if (deadline <= now() || !isCurrent()) {
      break;
    }
    const op = randomUUID();
    const authority = {
      ...version,
      lease,
      group: physical.group,
      scopeId: capability.scopeId,
      ledgerGeneration: capability.ledgerGeneration,
    };
    const claim = await repository.claimAndReserve({
      ...authority,
      operationId: op,
      charge: physical.prepared.charge,
      ...(capability.mode === 'live_integration'
        ? { meterPolicy: capability.meters }
        : {}),
    });
    if (claim.kind !== 'confirmed' || !claim.value.attemptId) {
      if (claim.kind === 'refused' && claim.reason === 'quota_exhausted') {
        for (const work of selected) {
          work.row = await repository.readCase(work.identity);
        }
      } else {
        for (const work of selected) {
          work.deferred = true;
        }
      }
      if (
        claim.kind === 'refused' &&
        ['work_unavailable', 'retry_deferred'].includes(claim.reason)
      ) {
        continue;
      }
      break;
    }
    const binding: ScreeningAttemptIdentityV3 = {
      ...version,
      group: physical.group,
      attemptId: claim.value.attemptId,
    };
    if (!(await recheck(deadline)) || !(await sameStore(deadline))) {
      break;
    }
    const credential = await getCredential(deadline);
    if (credential === null) {
      return { kind: 'refused', reason: 'credential_refused' };
    }
    const permission: { kind?: 'confirmed' | 'refused' | 'uncertain' } = {};
    const response = await runGroqScreeningAttemptV3(physical.prepared, {
      signal,
      now,
      credential,
      executionDeadlineMs: deadline,
      cleanupDeadlineMs: Math.min(commandCutoff, deadline + 500),
      ...(effects.offlineTransport
        ? { offlineTransport: effects.offlineTransport }
        : {}),
      async authorizeAndStart(start) {
        if (!(await recheck(deadline)) || !(await sameStore(deadline))) {
          return;
        }
        const authorized = await repository.markDispatchAuthorized({
          ...binding,
          lease,
          expectedCharge: physical.prepared.charge,
          deadlineMs: deadline,
          operationId: op + '-authorize',
        });
        permission.kind = authorized.kind;
        if (
          authorized.kind !== 'confirmed' ||
          !(await repository.confirmDispatch({
            ...authority,
            ...binding,
            expectedCharge: physical.prepared.charge,
            deadlineMs: deadline,
          })) ||
          !(await recheck(deadline))
        ) {
          return;
        }
        start({
          signal,
          expiresAtMs: Math.min(
            deadline,
            authorized.value.authorizationUntilMs ?? 0,
          ),
          isCurrent: () => {
            const utc = utcNow();
            return (
              isCurrent() &&
              utc < (authorized.value.authorizationUntilUtcMs ?? 0) &&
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
    if (permission.kind === 'uncertain') {
      return { kind: 'refused', reason: 'dispatch_uncertain' };
    }
    if (permission.kind !== 'confirmed') {
      break;
    }
    let publish = false;
    if (
      response.observations.some(({ validation }) => validation?.kind === 'ok')
    ) {
      publish =
        (await recheck(commandCutoff)) && (await sameStore(commandCutoff));
    }
    const settled = await repository.settleAttempt({
      ...binding,
      lease,
      operationId: op + '-settle',
      receipt: response.receipt,
      observations: response.observations,
      publicationAllowed: () => publish && isCurrent(),
    });
    if (settled.kind !== 'confirmed') {
      return { kind: 'refused', reason: 'settlement_unconfirmed' };
    }
    if (!isCurrent()) {
      for (const work of selected) {
        work.row = null;
      }
      break;
    }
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
    if (
      response.receipt.status === 429 ||
      response.receipt.metering.kind === 'contradictory'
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
