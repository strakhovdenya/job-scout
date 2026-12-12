import {
  canonicalIngestionJson,
  hashIngestionJson,
  screeningBoundSchema,
  screeningAttemptStateV3Schema,
  screeningMeterSettlementSchema,
  screeningMeterSettlementMatchesReceipt,
  screeningObservationV3Schema,
  screeningPhysicalReceiptV3Schema,
  screeningParticipationDispositionV3Schema,
  screeningParticipationSlotV3Schema,
  screeningQuotaDeferredV3Schema,
  screeningQuotaIdSchema as id,
  screeningQuotaTimeSchema as time,
  screeningRequestDigestSchema as digest,
  screeningRequestBindingV3Schema,
  screeningResultV3Schema,
  screeningStoredObservationV3Schema,
  screeningWorkIdentitySchema,
  type ScreeningParticipantEvidenceV3,
} from '@job-scout/core';
import type {
  ScreeningGroupV3,
  ScreeningProofV3,
  ScreeningWorkRowV3,
} from './contracts.ts';
import { decoder } from './documents.ts';
import { exactFields, parseStored } from '../ingestion/documents.ts';
import { IngestionRepositoryError } from '../ingestion/contracts.ts';

export const workBytesV3 = 51_200;
export const participationBytesV3 = 9_800;
export const resultBytesV3 = 10_400;
const attemptBytesV3 = 4_096;
export const witnessBytesV3 = 1_024;
export const bytesOf = (value: unknown) =>
  Buffer.byteLength(canonicalIngestionJson(value));
const version = screeningResultV3Schema.pick({ schemaVersion: true });
export const workIdentityV3Schema = screeningWorkIdentitySchema
  .omit({
    requestDigest: true,
  })
  .extend(version.shape);

const participant = screeningParticipationSlotV3Schema.extend({
  identity: workIdentityV3Schema,
});
export const groupV3Schema = screeningRequestBindingV3Schema
  .extend({
    members: participant.array().min(1).max(2),
  })
  .refine(({ members }) => {
    const first = members.at(0)?.identity;
    if (!first) {
      return false;
    }
    const profile = hashIngestionJson(first.basis.profile);
    return (
      members.every(
        ({ identity, position, localId }, index) =>
          position === index &&
          localId === 'p' + String(index + 1) &&
          identity.campaignId === first.campaignId &&
          identity.campaignDigest === first.campaignDigest &&
          hashIngestionJson(identity.basis.profile) === profile,
      ) &&
      new Set(members.map(({ identity }) => identity.caseId)).size ===
        members.length &&
      new Set(members.map(({ identity }) => identity.basis.recordId)).size ===
        members.length
    );
  });

const participation = screeningParticipationSlotV3Schema
  .extend({
    attemptId: digest,
    ordinal: time.min(1).max(4),
    logicalCommandId: id,
    disposition: screeningParticipationDispositionV3Schema.optional(),
    observation: screeningStoredObservationV3Schema.optional(),
  })
  .refine(
    (value) =>
      value.localId === 'p' + String(value.position + 1) &&
      (!value.observation || value.observation.id === value.localId) &&
      bytesOf(value) <= participationBytesV3,
  );

export const storedWorkV3Schema = version
  .extend({
    identity: workIdentityV3Schema,
    participations: participation.array().max(4),
    accepted: screeningResultV3Schema.nullable(),
    nextEligibleAtMs: time.nullable(),
    quotaDeferred: screeningQuotaDeferredV3Schema.optional(),
  })
  .refine((value) => {
    const accepted = value.participations.filter(
      ({ disposition }) => disposition === 'accepted',
    );
    const generated = accepted[0];
    return (
      bytesOf(value) <= workBytesV3 &&
      value.participations.every(
        (entry, index) =>
          entry.ordinal === index + 1 &&
          (entry.disposition !== undefined ||
            index === value.participations.length - 1) &&
          (entry.observation?.validation?.kind !== 'ok' ||
            entry.disposition === 'accepted'),
      ) &&
      new Set(value.participations.map(({ attemptId }) => attemptId)).size ===
        value.participations.length &&
      accepted.length === Number(value.accepted !== null) &&
      (!value.accepted ||
        (generated === value.participations.at(-1) &&
          generated?.attemptId === value.accepted.attemptId &&
          generated.position === value.accepted.position &&
          generated.observation?.validation?.kind === 'ok' &&
          generated.observation.rawOutcome ===
            value.accepted.decision.outcome &&
          generated.localId === value.accepted.decision.id &&
          hashIngestionJson(value.accepted.decision.basis) ===
            hashIngestionJson(value.identity.basis) &&
          screeningObservationV3Schema.safeParse(
            publicObservationV3(generated.observation, value.accepted.decision),
          ).success))
    );
  });
export type StoredWorkV3 = ReturnType<typeof storedWorkV3Schema.parse>;

function publicObservationV3(
  observation: ReturnType<typeof screeningStoredObservationV3Schema.parse>,
  decision: NonNullable<ScreeningWorkRowV3['accepted']>['decision'] | undefined,
): ScreeningParticipantEvidenceV3 {
  const { validation, ...evidence } = observation;
  const fields = {
    structuralValid: evidence.structuralValid,
    factualEvidence: evidence.factualEvidence,
    ...(validation?.rawTechnical
      ? { rawTechnical: validation.rawTechnical }
      : {}),
  };
  if (validation?.kind === 'ok' && decision) {
    return {
      ...evidence,
      validation: { ...fields, kind: 'ok', value: decision },
    };
  }
  if (validation?.kind === 'unresolved') {
    return {
      ...evidence,
      validation: {
        ...fields,
        kind: 'unresolved',
        problem: validation.problem,
      },
    };
  }
  return { ...evidence, validation: null };
}

export function publicWorkV3(row: StoredWorkV3): ScreeningWorkRowV3 {
  const { identity, accepted, nextEligibleAtMs } = row;
  const participations = row.participations.map(
    ({ observation, disposition, ...pointer }) => {
      return {
        ...pointer,
        ...(disposition ? { disposition } : {}),
        ...(observation
          ? {
              observation: publicObservationV3(observation, accepted?.decision),
            }
          : {}),
      };
    },
  );
  return {
    identity,
    accepted,
    nextEligibleAtMs,
    participations,
    ...(row.quotaDeferred ? { quotaDeferred: true } : {}),
  };
}

export function storeObservationV3(
  observation: ReturnType<typeof screeningObservationV3Schema.parse>,
  accept: boolean,
): ReturnType<typeof screeningStoredObservationV3Schema.parse> {
  const { validation, ...evidence } = observation;
  if (!validation) {
    return { ...evidence, validation: null };
  }
  const rawTechnical = validation.rawTechnical
    ? { rawTechnical: validation.rawTechnical }
    : {};
  if (validation.kind === 'ok' && accept) {
    return { ...evidence, validation: { kind: 'ok', ...rawTechnical } };
  }
  return {
    ...evidence,
    validation: {
      kind: 'unresolved',
      problem:
        validation.kind === 'unresolved'
          ? validation.problem
          : { code: 'cancelled', field: 'response' },
      ...rawTechnical,
    },
  };
}

const journalMember = screeningParticipationSlotV3Schema.extend({
  workKey: digest,
  identityDigest: digest,
  ordinal: time.min(1).max(4),
});
export const attemptDocumentV3Schema = version
  .extend({
    id: digest,
    request: screeningRequestBindingV3Schema,
    members: journalMember.array().min(1).max(2),
    logicalCommandId: id,
    ownerGeneration: time.min(1),
    scopeId: id,
    ledgerGeneration: id,
    meterFingerprint: digest,
    charge: screeningBoundSchema,
    state: screeningAttemptStateV3Schema,
    authorizationUntilMs: time.optional(),
    receipt: screeningPhysicalReceiptV3Schema.optional(),
    metering: screeningMeterSettlementSchema.optional(),
  })
  .refine(
    (value) =>
      bytesOf(value) <= attemptBytesV3 &&
      value.members.every(
        (member, index) =>
          member.position === index &&
          member.localId === 'p' + String(index + 1),
      ) &&
      new Set(value.members.map(({ workKey }) => workKey)).size ===
        value.members.length &&
      (value.state === 'settled') ===
        (value.receipt !== undefined && value.metering !== undefined) &&
      (value.receipt === undefined) === (value.metering === undefined) &&
      (!value.receipt ||
        !value.metering ||
        screeningMeterSettlementMatchesReceipt({
          charge: value.charge,
          receipt: value.receipt,
          metering: value.metering,
        })) &&
      (value.authorizationUntilMs !== undefined) ===
        (value.state === 'authorized' || value.state === 'settled'),
  );
export type StoredAttemptV3 = ReturnType<typeof attemptDocumentV3Schema.parse>;

export function requestOf(group: ScreeningGroupV3) {
  const { members: _members, ...request } = group;
  return request;
}

export const proofV3Schema = decoder((value): ScreeningProofV3 | null => {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || !('transition' in value)) {
    throw new IngestionRepositoryError('unusable_record');
  }
  const { transition } = value;
  if (transition === 'registered') {
    const { workKey } = exactFields(value, ['transition', 'workKey']);
    return { transition, workKey: parseStored(digest, workKey) };
  }
  if (transition === 'reserved') {
    const { attemptId } = exactFields(value, ['transition', 'attemptId']);
    return { transition, attemptId: parseStored(digest, attemptId) };
  }
  if (transition === 'authorized') {
    const keys = ['transition', 'attemptId', 'authorizationUntilMs'];
    if ('authorizationUntilUtcMs' in value) {
      keys.push('authorizationUntilUtcMs');
    }
    const { attemptId, authorizationUntilMs, authorizationUntilUtcMs } =
      exactFields(value, keys);
    return {
      transition,
      attemptId: parseStored(digest, attemptId),
      authorizationUntilMs: parseStored(time, authorizationUntilMs),
      ...(authorizationUntilUtcMs === undefined
        ? {}
        : {
            authorizationUntilUtcMs: parseStored(time, authorizationUntilUtcMs),
          }),
    };
  }
  if (transition === 'settled') {
    const { attemptId, outcomes } = exactFields(value, [
      'transition',
      'attemptId',
      'outcomes',
    ]);
    return {
      transition,
      attemptId: parseStored(digest, attemptId),
      outcomes: parseStored(
        screeningParticipationDispositionV3Schema.array().min(1).max(2),
        outcomes,
      ),
    };
  }
  throw new IngestionRepositoryError('unusable_record');
});
