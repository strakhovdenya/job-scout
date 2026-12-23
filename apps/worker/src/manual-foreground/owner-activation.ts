import { createHash, timingSafeEqual } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  rankingDecisionsAllowanceSchema,
  rankingDecisionsMeterBindingSchema,
  screeningRequestDigestSchema,
  type ScreeningAllowance,
} from '@job-scout/core';
import { z } from 'zod';
import { boundedEffect } from '../screening/durable/admission.ts';
import type { ForegroundInput, ForegroundEffects } from './contracts.ts';

const hub = 'http://127.0.0.1:4403';
const reference = z.string().min(1).max(256);
const activationSchema = z.strictObject({
  ownerApproval: reference,
  sourcePermission: reference,
  providerTerms: reference,
  dataHandling: reference,
  quotaContinuity: reference,
  credentialReference: reference,
  himalayasSourcePermission: reference.optional(),
});

const bounds = z.object({
  purpose: z.literal('owner_first_test'),
  datasetId: z.uuid(),
  projectId: z.literal('demo-job-scout-first-test'),
  profilePath: z.string().min(1).max(4096),
  privateRoot: z.string().min(1).max(4096),
  volumeId: reference,
  hubUrl: z.literal(hub),
  storageRoot: z.string().min(1).max(4096),
  startsAtMs: z.int().positive(),
  expiresAtMs: z.int().positive(),
});
const route = bounds.extend(rankingDecisionsMeterBindingSchema.shape);
const approvalSchema = route.extend({
  credentialReference: reference,
  credentialDigest: screeningRequestDigestSchema,
  sessionId: z.uuid(),
});
const permissionSchema = bounds.extend({
  source: z.enum(['jobicy', 'himalayas']),
  revision: reference,
  operations: z
    .array(z.enum(['collect', 'status', 'store', 'display', 'ai']))
    .max(5),
});
const providerSchema = route.extend({
  tier: z.literal('free'),
  billingEnabled: z.literal(false),
});
const dataSchema = route.extend({ allowed: z.literal(true) });
const quotaSchema = route.extend({
  allowance: rankingDecisionsAllowanceSchema,
  inputHeadroom: z.object({
    unit: z.literal('utf8_bytes_with_framing'),
    framingTokens: z.literal(762),
  }),
});
type Bounds = z.output<typeof bounds>;

export async function bindOwnerLedger(
  profilePath: string,
  binding: string,
  openingAllowance: ScreeningAllowance,
  currentAllowance: ScreeningAllowance | null,
  onMismatch?: (detail: {
    ledgerRemaining?: number;
    quotaRemaining?: number;
  }) => void,
) {
  const marker = join(dirname(profilePath), '.jobscout-first-test-ledger');
  const requestHeadroom = (allowance: ScreeningAllowance) =>
    Math.min(
      ...allowance.meters
        .filter(({ unit }) => unit === 'requests')
        .map(({ remaining }) => remaining),
    );
  const encode = (remaining: number) =>
    binding + String(remaining).padStart(16, '0');
  const read = async (file: Awaited<ReturnType<typeof open>>) => {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(81), 0, 81, 0);
    const markerValue = buffer.subarray(0, bytesRead).toString('ascii');
    if (
      bytesRead !== 80 ||
      markerValue.slice(0, 64) !== binding ||
      !/^\d{16}$/u.test(markerValue.slice(64))
    ) {
      throw new Error('Ledger marker unavailable');
    }
    return parseInt(markerValue.slice(64), 10);
  };
  let state: 'current' | 'opening';
  try {
    const stat = await lstat(marker);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== 80 ||
      !currentAllowance
    ) {
      return null;
    }
    const file = await open(marker, 'r');
    try {
      const ledgerRemaining = await read(file);
      const quotaRemaining = requestHeadroom(currentAllowance);
      if (quotaRemaining > ledgerRemaining) {
        onMismatch?.({ ledgerRemaining, quotaRemaining });
        return null;
      }
    } finally {
      await file.close();
    }
    state = 'current';
  } catch (error) {
    if (
      !(error instanceof Error && 'code' in error && error.code === 'ENOENT') ||
      currentAllowance
    ) {
      return null;
    }
    try {
      const file = await open(marker, 'wx', 0o600);
      try {
        await file.writeFile(
          encode(requestHeadroom(openingAllowance)),
          'ascii',
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
    state = 'opening';
  }
  let lastWrite: { previous: number; written: number } | null = null;
  return {
    state,
    async recordReservation(allowance: ScreeningAllowance) {
      const remaining = requestHeadroom(allowance);
      const file = await open(marker, 'r+');
      try {
        const previous = await read(file);
        if (
          !Number.isSafeInteger(remaining) ||
          remaining < 0 ||
          remaining >= previous
        ) {
          return false;
        }
        const bytes = Buffer.from(encode(remaining), 'ascii');
        const { bytesWritten } = await file.write(bytes, 0, bytes.length, 0);
        await file.sync();
        if (bytesWritten === bytes.length) {
          lastWrite = { previous, written: remaining };
          return true;
        }
        return false;
      } finally {
        await file.close();
      }
    },
    async reconcileAbortedReservation(allowance: ScreeningAllowance) {
      if (lastWrite === null) {
        return false;
      }
      const remaining = requestHeadroom(allowance);
      if (
        !Number.isSafeInteger(remaining) ||
        remaining !== lastWrite.previous
      ) {
        return false;
      }
      const file = await open(marker, 'r+');
      try {
        const onDisk = await read(file);
        if (onDisk !== lastWrite.written) {
          return false;
        }
        const bytes = Buffer.from(encode(remaining), 'ascii');
        const { bytesWritten } = await file.write(bytes, 0, bytes.length, 0);
        await file.sync();
        if (bytesWritten === bytes.length) {
          lastWrite = null;
          return true;
        }
        return false;
      } finally {
        await file.close();
      }
    },
  };
}

export async function admitOwnerActivation(
  input: ForegroundInput,
  effects: ForegroundEffects,
  deadlineMs: number,
) {
  const parsed = activationSchema.safeParse(input.activation);
  const { readEvidence, inspectStore } = effects;
  if (
    !parsed.success ||
    !readEvidence ||
    !inspectStore ||
    input.store?.hubUrl !== hub ||
    !input.settings.policy
  ) {
    return null;
  }
  const activation = parsed.data;
  const policy = input.settings.policy;
  const check = <T>(effect: () => Promise<T>) =>
    boundedEffect(
      effect,
      effects.signal,
      Math.min(5_000, deadlineMs - effects.now()),
    );
  const store = await check(inspectStore);
  if (
    !store.processId ||
    !store.volumeId ||
    store.hubUrl !== hub ||
    store.storageRoot !== input.store.storageRoot
  ) {
    return null;
  }
  const hubResponse = await check(() =>
    fetch(hub + '/emulators', {
      redirect: 'error',
      signal: AbortSignal.any([effects.signal, AbortSignal.timeout(3_000)]),
    }),
  );
  if (
    !hubResponse.ok ||
    !z
      .object({ firestore: z.object({ port: z.literal(8080) }) })
      .safeParse(await hubResponse.json()).success
  ) {
    return null;
  }
  const match = (value: Bounds) => {
    const now = effects.utcNow();
    return (
      value.datasetId === input.datasetId &&
      value.profilePath === input.profilePath &&
      value.privateRoot === input.privateRoot &&
      value.volumeId === store.volumeId &&
      value.storageRoot === store.storageRoot &&
      value.startsAtMs <= now &&
      now < value.expiresAtMs &&
      !effects.signal.aborted
    );
  };
  const read = (ref: string) => check(() => readEvidence(ref));
  const owner = approvalSchema.safeParse(await read(activation.ownerApproval));
  if (
    !owner.success ||
    !match(owner.data) ||
    (!input.autoSessionId && owner.data.sessionId !== input.sessionId) ||
    owner.data.credentialReference !== activation.credentialReference
  ) {
    return null;
  }
  const sourcePermission = async (
    operation?: 'collect' | 'status' | 'display' | 'ai',
  ) => {
    const permission = permissionSchema.safeParse(
      await read(activation.sourcePermission),
    );
    return (
      permission.success &&
      match(permission.data) &&
      permission.data.revision === policy.revision &&
      ['collect', 'status', 'store', 'display'].every((name) =>
        permission.data.operations.some((allowed) => allowed === name),
      ) &&
      (operation === undefined ||
        permission.data.operations.includes(operation)) &&
      effects.utcNow() < Date.parse(policy.validUntil)
    );
  };
  if (!(await sourcePermission())) {
    return null;
  }
  const { providerProjectId, model, endpoint } = owner.data;
  const meterBinding = { providerProjectId, model, endpoint };
  const sameRoute = (value: z.output<typeof route>) =>
    match(value) && value.providerProjectId === providerProjectId;
  const readAiAuthority = async () => {
    const [terms, data, quota] = await Promise.all([
      read(activation.providerTerms).then((value) =>
        providerSchema.safeParse(value),
      ),
      read(activation.dataHandling).then((value) =>
        dataSchema.safeParse(value),
      ),
      read(activation.quotaContinuity).then((value) =>
        quotaSchema.safeParse(value),
      ),
    ]);
    if (
      !terms.success ||
      !data.success ||
      !quota.success ||
      !sameRoute(terms.data) ||
      !sameRoute(data.data) ||
      !sameRoute(quota.data)
    ) {
      return null;
    }
    return {
      allowance: quota.data.allowance,
      validFromMs: Math.max(
        owner.data.startsAtMs,
        terms.data.startsAtMs,
        data.data.startsAtMs,
        quota.data.startsAtMs,
      ),
      expiresAtMs: Math.min(
        owner.data.expiresAtMs,
        terms.data.expiresAtMs,
        data.data.expiresAtMs,
        quota.data.expiresAtMs,
      ),
    };
  };
  const credentialDigest = Buffer.from(owner.data.credentialDigest, 'hex');
  return {
    store,
    sourcePermission,
    meterBinding,
    aiAuthority:
      input.collectionOnly ||
      policy.ai !== 'allowed' ||
      !(await sourcePermission('ai'))
        ? null
        : await readAiAuthority(),
    verifyAi: async () => {
      const current = approvalSchema.safeParse(
        await read(activation.ownerApproval),
      );
      return (
        current.success &&
        sameRoute(current.data) &&
        (input.autoSessionId === true ||
          current.data.sessionId === input.sessionId) &&
        current.data.credentialDigest === owner.data.credentialDigest &&
        current.data.credentialReference === activation.credentialReference &&
        (await sourcePermission('ai')) &&
        (await readAiAuthority()) !== null
      );
    },
    loadCredential: async () => {
      const value = await effects.loadCredential(
        activation.credentialReference,
      );
      const digest = createHash('sha256').update(value).digest();
      return timingSafeEqual(digest, credentialDigest) ? value : '';
    },
  };
}
