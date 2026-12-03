import {
  canonicalIngestionJson,
  ingestionCountSchema,
  ingestionUuidSchema,
  screeningAllowanceSchema,
  screeningAttemptReceiptSchema,
  screeningAttemptSchema,
  screeningChargeSchema,
  screeningDecisionV2Schema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningWorkIdentitySchema,
} from '@job-scout/core';
import { exactFields, parseStored } from '../ingestion/documents.ts';
import { IngestionRepositoryError } from '../ingestion/contracts.ts';
import type { ScreeningLease } from './contracts.ts';

export interface Decoder<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export function decoder<T>(parse: (value: unknown) => T): Decoder<T> {
  return {
    safeParse(value) {
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        if (error instanceof IngestionRepositoryError) {
          return { success: false };
        }
        throw error;
      }
    },
  };
}

function requireStorage(condition: boolean) {
  if (!condition) {
    throw new IngestionRepositoryError('unusable_record');
  }
}

const id = screeningQuotaIdSchema;
const time = screeningQuotaTimeSchema;
const generation = ingestionCountSchema.min(1);
const digest = screeningRequestDigestSchema;
const leaseFields = [
  'token',
  'generation',
  'logicalCommandId',
  'expiresAtMs',
  'commandDeadlineMs',
];

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return value;
}

function readLease(value: unknown): ScreeningLease {
  const fields = exactFields(value, leaseFields);
  return {
    token: parseStored(id, fields.token),
    generation: parseStored(generation, fields.generation),
    logicalCommandId: parseStored(id, fields.logicalCommandId),
    expiresAtMs: finite(fields.expiresAtMs),
    commandDeadlineMs: finite(fields.commandDeadlineMs),
  };
}

export const leaseSchema = decoder(readLease);
export const emptySchema = decoder((value) => {
  requireStorage(value === null);
  return null;
});

const claimFields = ['workKey', 'scopeId', 'attemptId'];
function readClaim(value: unknown) {
  const claim = exactFields(value, claimFields);
  return {
    workKey: parseStored(digest, claim.workKey),
    scopeId: parseStored(id, claim.scopeId),
    attemptId: parseStored(digest, claim.attemptId),
  };
}

function readOwner(value: unknown) {
  const fields = exactFields(value, [
    'generation',
    'lastUtc',
    'active',
    'claimed',
  ]);
  const ownerGeneration = parseStored(generation, fields.generation);
  let active: (ScreeningLease & { utcExpiry: number }) | null = null;
  if (fields.active !== null) {
    const { utcExpiry, ...lease } = exactFields(fields.active, [
      ...leaseFields,
      'utcExpiry',
    ]);
    active = { ...readLease(lease), utcExpiry: parseStored(time, utcExpiry) };
    requireStorage(active.generation === ownerGeneration);
  }
  const claimed = fields.claimed === null ? null : readClaim(fields.claimed);
  requireStorage(!claimed || active !== null);
  return {
    generation: ownerGeneration,
    lastUtc: parseStored(time, fields.lastUtc),
    active,
    claimed,
  };
}

export const ownerSchema = decoder(readOwner);
export type Owner = ReturnType<typeof readOwner>;

function readCommand(value: unknown) {
  const { deadline, lastClosedAt, limit, debit } = exactFields(value, [
    'deadline',
    'lastClosedAt',
    'limit',
    'debit',
  ]);
  return {
    deadline: parseStored(time, deadline),
    lastClosedAt: parseStored(time.nullable(), lastClosedAt),
    limit: parseStored(screeningChargeSchema, limit),
    debit: parseStored(screeningChargeSchema, debit),
  };
}

export const commandSchema = decoder(readCommand);

function readQuota(value: unknown) {
  const { datasetId, allowance, lastUtc, storeIdentity, recovery, closed } =
    exactFields(value, [
      'datasetId',
      'allowance',
      'lastUtc',
      'storeIdentity',
      'recovery',
      'closed',
    ]);
  if (
    typeof closed !== 'boolean' ||
    (recovery !== 'current' && recovery !== 'reset' && recovery !== 'restored')
  ) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return {
    datasetId: parseStored(ingestionUuidSchema, datasetId),
    allowance: parseStored(screeningAllowanceSchema, allowance),
    lastUtc: parseStored(time, lastUtc),
    storeIdentity: parseStored(digest, storeIdentity),
    recovery,
    closed,
  };
}

export const quotaSchema = decoder(readQuota);
export type Quota = ReturnType<typeof readQuota>;

export const storedAttemptSchema = screeningAttemptSchema
  .extend({
    scopeId: id,
    ledgerGeneration: id,
    ownerGeneration: generation,
    updatedAt: time,
    meterFingerprint: digest,
    settlement: screeningAttemptReceiptSchema.optional(),
  })
  .refine(
    (value) =>
      Buffer.byteLength(canonicalIngestionJson(value)) <= 4096 &&
      (value.state === 'settled') === (value.settlement !== undefined),
  );

export type StoredAttempt = ReturnType<typeof storedAttemptSchema.parse>;

function readWork(value: unknown) {
  const {
    identity,
    accepted,
    attempts: journal,
    nextEligibleAtMs,
  } = exactFields(value, [
    'identity',
    'accepted',
    'attempts',
    'nextEligibleAtMs',
  ]);
  requireStorage(Buffer.byteLength(canonicalIngestionJson(value)) <= 16384);
  const attempts = parseStored(storedAttemptSchema.array().max(4), journal);
  const decision = parseStored(screeningDecisionV2Schema.nullable(), accepted);
  const basis = parseStored(screeningWorkIdentitySchema, identity);
  const acceptedAttempts = attempts.filter(
    ({ settlement }) => settlement?.kind === 'accepted',
  );
  requireStorage(
    attempts.every(
      (attempt, index) =>
        attempt.ordinal === index + 1 &&
        (attempt.state === 'settled' || index === attempts.length - 1),
    ) &&
      acceptedAttempts.length === Number(decision !== null) &&
      (!decision ||
        canonicalIngestionJson(decision.basis) ===
          canonicalIngestionJson(basis.basis)),
  );
  return {
    identity: basis,
    attempts,
    accepted: decision,
    nextEligibleAtMs: parseStored(time.nullable(), nextEligibleAtMs),
  };
}

export const workSchema = decoder(readWork);
export type Work = ReturnType<typeof readWork>;

export const campaignSchema = decoder((value) => {
  const fields = exactFields(value, ['digest']);
  return { digest: parseStored(digest, fields.digest) };
});

export const attemptDocumentSchema = decoder((value) => {
  const fields = exactFields(value, ['workIdentity', 'entry']);
  return {
    workIdentity: parseStored(digest, fields.workIdentity),
    entry: parseStored(storedAttemptSchema, fields.entry),
  };
});
