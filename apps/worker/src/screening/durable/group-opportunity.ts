import { randomUUID } from 'node:crypto';
import {
  prepareGroqScreeningAttemptV3,
  runGroqScreeningAttemptV3,
} from '@job-scout/agent';
import {
  prepareScreeningContextV3,
  type CandidateProfileV1,
  type ScreeningBasisV1,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type {
  ScreeningAttemptIdentityV3,
  ScreeningGroupV3,
  ScreeningLease,
  ScreeningRepository,
  ScreeningWorkIdentityV3,
  ScreeningWorkRowV3,
} from '@job-scout/firestore';
import {
  matchesAllowance,
  type dispatchWindow,
  type getAdmissionV3,
} from './admission.ts';
import type {
  DurableScreeningEffects,
  DurableScreeningManifestV3,
  DurableScreeningRunV3,
} from './contracts.ts';

export type GroupAdmission = NonNullable<
  Awaited<ReturnType<typeof getAdmissionV3>>
>;
const version = { schemaVersion: 3 } as const;

export interface GroupWork {
  readonly identity: ScreeningWorkIdentityV3;
  readonly basis: ScreeningBasisV1;
  row: ScreeningWorkRowV3 | null;
  readonly commandEligibleAtMs: number | null;
  deferred?: true;
}

export function prepareGroup(
  cases: readonly GroupWork[],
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

type OpportunityResult =
  | { kind: 'continue' }
  | { kind: 'stop' }
  | Extract<DurableScreeningRunV3, { kind: 'refused' }>
  | {
      kind: 'settled';
      binding: ScreeningAttemptIdentityV3;
      receipt: ScreeningPhysicalReceiptV3;
    };

export async function executeGroupOpportunity({
  selected,
  profile,
  admission,
  repository,
  lease,
  effects,
  window,
  sameStore,
}: {
  selected: readonly GroupWork[];
  profile: CandidateProfileV1;
  admission: GroupAdmission;
  repository: ScreeningRepository;
  lease: ScreeningLease;
  effects: DurableScreeningEffects;
  window: ReturnType<typeof dispatchWindow>;
  sameStore: (deadline: number) => Promise<boolean>;
}): Promise<OpportunityResult> {
  const {
    capability,
    command: { manifest },
  } = admission;
  const { signal, now, utcNow } = effects;
  const { commandCutoff, getCredential, isCurrent, recheck, pace } = window;
  const physical = prepareGroup(selected, profile, manifest);
  if (!physical) {
    for (const work of selected) {
      work.deferred = true;
    }
    return { kind: 'continue' };
  }
  const balance = await repository.readAllowance(capability.scopeId);
  if (!balance || !matchesAllowance(capability, balance)) {
    return { kind: 'stop' };
  }
  const nextEligibleAtMs = Math.max(
    balance.nextEligibleAtMs,
    ...selected.map(({ row }) => row?.nextEligibleAtMs ?? 0),
  );
  const delay = Math.max(0, nextEligibleAtMs - utcNow());
  if (!(await pace(delay))) {
    return { kind: 'stop' };
  }
  const utc = utcNow();
  const deadline = Math.min(
    commandCutoff,
    now() + 30_000,
    now() + capability.expiresAtMs - utc,
    ...balance.meters.map(({ endsAtMs }) => now() + endsAtMs - utc),
  );
  if (deadline <= now() || !isCurrent()) {
    return { kind: 'stop' };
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
      return { kind: 'continue' };
    }
    return { kind: 'stop' };
  }
  const binding: ScreeningAttemptIdentityV3 = {
    ...version,
    group: physical.group,
    attemptId: claim.value.attemptId,
  };
  if (!(await recheck(deadline)) || !(await sameStore(deadline))) {
    return { kind: 'stop' };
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
              ({ startsAtMs, endsAtMs }) => startsAtMs <= utc && utc < endsAtMs,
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
    return { kind: 'stop' };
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
  return { kind: 'settled', binding, receipt: response.receipt };
}
