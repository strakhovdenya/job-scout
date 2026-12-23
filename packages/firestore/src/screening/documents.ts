import {
  canonicalIngestionJson,
  rankingDecisionsMeterBindingSchema,
  rankingDecisionsAllowanceSchema,
  rankingDecisionsVersion,
  ingestionCountSchema,
  ingestionUuidSchema,
  screeningAllowanceSchema,
  screeningAttemptReceiptSchema,
  screeningAttemptSchema,
  screeningChargeSchema,
  screeningDecisionV2Schema,
  screeningLimits,
  screeningMeterUnitSchema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningWorkIdentitySchema,
} from '@job-scout/core';
import { exactFields, parseStored } from '../ingestion/documents.ts';
import { IngestionRepositoryError } from '../ingestion/contracts.ts';
import type { ScreeningLease } from './contracts.ts';
import { initialStorageBudget } from './storage-budget.ts';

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

export const emptySchema = decoder((value) => {
  requireStorage(value === null);
  return null;
});

const claimFields = ['workKey', 'scopeId', 'attemptId'];
export type Claim = { scopeId: string; attemptId: string } & (
  | { schemaVersion: 3; workKey?: never }
  | { schemaVersion: 'ranking-v1'; workKey?: never }
  | { schemaVersion: typeof rankingDecisionsVersion; workKey?: never }
  | { schemaVersion?: never; workKey: string }
);
function readClaim(value: unknown): Claim {
  if (value !== null && typeof value === 'object' && 'schemaVersion' in value) {
    const claim = exactFields(value, ['schemaVersion', 'scopeId', 'attemptId']);
    requireStorage(
      claim.schemaVersion === 3 ||
        claim.schemaVersion === 'ranking-v1' ||
        claim.schemaVersion === rankingDecisionsVersion,
    );
    const binding = {
      scopeId: parseStored(id, claim.scopeId),
      attemptId: parseStored(digest, claim.attemptId),
    };
    if (claim.schemaVersion === 3) {
      return { ...binding, schemaVersion: 3 as const };
    }
    if (claim.schemaVersion === rankingDecisionsVersion) {
      return { ...binding, schemaVersion: rankingDecisionsVersion };
    }
    return { ...binding, schemaVersion: 'ranking-v1' as const };
  }
  const claim = exactFields(value, claimFields);
  return {
    workKey: parseStored(digest, claim.workKey),
    scopeId: parseStored(id, claim.scopeId),
    attemptId: parseStored(digest, claim.attemptId),
  };
}

function readClaimSlot(value: unknown): Claim | Claim[] | null {
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    requireStorage(
      value.length > 0 && value.length <= screeningLimits.maxConcurrency,
    );
    const claims = value.map(readClaim);
    const seen = new Set<string>();
    for (const claim of claims) {
      requireStorage(!seen.has(claim.attemptId));
      seen.add(claim.attemptId);
    }
    return claims.length === 1 ? (claims[0] ?? null) : claims;
  }
  return readClaim(value);
}

export function ownerClaims(owner: Owner | null): Claim[] {
  if (!owner?.claimed) {
    return [];
  }
  return Array.isArray(owner.claimed) ? [...owner.claimed] : [owner.claimed];
}

export function findClaim(
  owner: Owner | null,
  attemptId: string,
): Claim | undefined {
  return ownerClaims(owner).find((claim) => claim.attemptId === attemptId);
}

function packClaims(claims: Claim[]): Claim | Claim[] | null {
  if (claims.length === 0) {
    return null;
  }
  return claims.length === 1 ? (claims[0] ?? null) : claims;
}

export function withClaim(owner: Owner, next: Claim): Claim | Claim[] | null {
  const existing = ownerClaims(owner).filter(
    (claim) => claim.attemptId !== next.attemptId,
  );
  return packClaims([...existing, next]);
}

export function withoutClaim(
  owner: Owner,
  attemptId: string,
): Claim | Claim[] | null {
  return packClaims(
    ownerClaims(owner).filter((claim) => claim.attemptId !== attemptId),
  );
}

function readOwner(value: unknown) {
  const fields = exactFields(value, [
    'generation',
    'lastUtc',
    'active',
    'claimed',
  ]);
  const ownerGeneration = parseStored(generation, fields.generation);
  let active:
    | (ScreeningLease & {
        utcExpiry: number;
        commandUtcDeadline: number | null;
      })
    | null = null;
  if (fields.active !== null) {
    const activeFields = [...leaseFields, 'utcExpiry'];
    if (
      typeof fields.active === 'object' &&
      'commandUtcDeadline' in fields.active
    ) {
      activeFields.push('commandUtcDeadline');
    }
    const { utcExpiry, commandUtcDeadline, ...lease } = exactFields(
      fields.active,
      activeFields,
    );
    active = {
      ...readLease(lease),
      utcExpiry: parseStored(time, utcExpiry),
      commandUtcDeadline:
        commandUtcDeadline === undefined
          ? null
          : parseStored(time, commandUtcDeadline),
    };
    requireStorage(active.generation === ownerGeneration);
  }
  const claimed = readClaimSlot(fields.claimed);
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
  const names = ['deadline', 'lastClosedAt', 'limit', 'debit'];
  if (value !== null && typeof value === 'object' && 'storage' in value) {
    names.push('storage');
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    'unrepresentableDebit' in value
  ) {
    names.push('unrepresentableDebit');
  }
  const {
    deadline,
    lastClosedAt,
    limit,
    debit,
    storage,
    unrepresentableDebit,
  } = exactFields(value, names);
  return {
    deadline: parseStored(time, deadline),
    lastClosedAt: parseStored(time.nullable(), lastClosedAt),
    limit: parseStored(screeningChargeSchema, limit),
    debit: parseStored(screeningChargeSchema, debit),
    ...(unrepresentableDebit === undefined
      ? {}
      : {
          unrepresentableDebit: parseStored(
            screeningMeterUnitSchema.array().min(1).max(4),
            unrepresentableDebit,
          ),
        }),
    // Older commands have no proof of unused storage credits.
    storage:
      storage === undefined || storage === null ? null : readStorage(storage),
  };
}

export const commandSchema = decoder(readCommand);
export type Command = ReturnType<typeof readCommand>;

function readStorage(value: unknown) {
  const fields = exactFields(value, [
    'reads',
    'writes',
    'finalReads',
    'finalWrites',
  ]);
  return {
    reads: parseStored(
      ingestionCountSchema.max(initialStorageBudget.reads),
      fields.reads,
    ),
    writes: parseStored(
      ingestionCountSchema.max(initialStorageBudget.writes),
      fields.writes,
    ),
    finalReads: parseStored(
      ingestionCountSchema.max(initialStorageBudget.finalReads),
      fields.finalReads,
    ),
    finalWrites: parseStored(
      ingestionCountSchema.max(initialStorageBudget.finalWrites),
      fields.finalWrites,
    ),
  };
}

export const acquisitionSchema = decoder((value) => {
  const { lease, storage } = exactFields(value, ['lease', 'storage']);
  return { lease: readLease(lease), storage: readStorage(storage) };
});

function readQuota(value: unknown) {
  const bindings =
    value !== null && typeof value === 'object' && 'meterBinding' in value
      ? ['meterBinding']
      : [];
  const {
    datasetId,
    allowance,
    lastUtc,
    storeIdentity,
    recovery,
    closed,
    meterBinding,
  } = exactFields(value, [
    'datasetId',
    'allowance',
    'lastUtc',
    'storeIdentity',
    'recovery',
    'closed',
    ...bindings,
  ]);
  if (
    typeof closed !== 'boolean' ||
    (recovery !== 'current' && recovery !== 'reset' && recovery !== 'restored')
  ) {
    throw new IngestionRepositoryError('unusable_record');
  }
  return {
    datasetId: parseStored(ingestionUuidSchema, datasetId),
    allowance: parseStored(
      bindings.length === 0
        ? screeningAllowanceSchema
        : rankingDecisionsAllowanceSchema,
      allowance,
    ),
    lastUtc: parseStored(time, lastUtc),
    storeIdentity: parseStored(digest, storeIdentity),
    recovery,
    closed,
    ...(bindings.length === 0
      ? {}
      : {
          meterBinding: parseStored(
            rankingDecisionsMeterBindingSchema,
            meterBinding,
          ),
        }),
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
  const names = ['identity', 'accepted', 'attempts', 'nextEligibleAtMs'];
  if (value !== null && typeof value === 'object' && 'quotaDeferred' in value) {
    names.push('quotaDeferred');
  }
  const {
    identity,
    accepted,
    attempts: journal,
    nextEligibleAtMs,
    quotaDeferred,
  } = exactFields(value, names);
  requireStorage(quotaDeferred === undefined || quotaDeferred === true);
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
    ...(quotaDeferred === true ? { quotaDeferred: true as const } : {}),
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
