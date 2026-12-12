import { createHash } from 'node:crypto';
import { screeningInstructionVersionV3 } from '@job-scout/agent';
import {
  candidateProfileSchema,
  hasConsistentScreeningLocalAuthorization,
  hasScreeningMeterCoverage,
  hashIngestionJson,
  sameScreeningMeterIdentity,
  screeningAllowanceSchema,
  screeningBoundSchema,
  screeningLocalAuthorizationFields,
  screeningMeterUnits,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  type ScreeningAllowance,
} from '@job-scout/core';
import type { ScreeningLease } from '@job-scout/firestore';
import { z } from 'zod';
import type { DurableInputCatalog } from '../evaluate-catalog.ts';
import { evaluationInputsSchema } from '../evaluation-catalog-contracts.ts';
import type {
  DurableScreeningCommand,
  DurableScreeningEffects,
  DurableScreeningManifestV3,
} from './contracts.ts';

export const frozenProfile =
  '1e63e2a1eea26f35e19f0517c348427d7eee42c6691c1ee9775fe73a1bc02eca';
const frozenInputs =
  '9f1a85f995c29daa7da75318a6b2674e76c89df32e892ff7fa7bd08f8f207380';
export const frozenLabels =
  'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5';
export const frozenAdjudication =
  '31a64696af4b8d3d44982975e7695e4a4bc9688a194a9875954b716e3df81583';
export const pinnedCohorts = {
  'held-out': { inputs: frozenInputs, labels: frozenLabels, size: 60 },
  tuning: {
    inputs: '8a65d7593b63a3ccbbc80f656835859b65cee14e4ddd9e93a788fab4d28f28a2',
    labels: 'c3887f09abdc57582310c0680fa882a1eff4a698609bb89eaed591295f938220',
    size: 4,
  },
} as const;
const b2Anchors = {
  inputs: '55acc3518095fa482de7333ee2c1ce97851e40aa1a90204f38179a52e788858f',
  labels: 'c3aaa4240aa2c43c4b4d239bf2ec5a30a55ec390cf795388f61091eb34ecfd16',
  size: 3,
};
const anchorIds: ReadonlySet<string> = new Set([
  'tune-b2-a',
  'tune-b2-b',
  'tune-b2-c',
]);

export function selectDurableCatalog(manifest?: DurableScreeningManifestV3): {
  inputCatalog: DurableInputCatalog;
  inputs: string;
  labels: string;
  size: number;
} | null {
  if (!manifest) {
    return { inputCatalog: 'held-out', ...pinnedCohorts['held-out'] };
  }
  const {
    cohort,
    inputDigest,
    labelManifestDigest,
    orderedCaseIds,
    groupSize,
  } = manifest;
  if (
    orderedCaseIds &&
    new Set(orderedCaseIds).size !== orderedCaseIds.length
  ) {
    return null;
  }
  const historical = pinnedCohorts[cohort];
  if (
    inputDigest === historical.inputs &&
    labelManifestDigest === historical.labels
  ) {
    if (cohort === 'held-out' && orderedCaseIds !== undefined) {
      return null;
    }
    return { inputCatalog: cohort, ...historical };
  }
  if (
    cohort === 'tuning' &&
    inputDigest === b2Anchors.inputs &&
    labelManifestDigest === b2Anchors.labels &&
    orderedCaseIds?.length === groupSize &&
    orderedCaseIds.every((id) => anchorIds.has(id))
  ) {
    return { inputCatalog: 'tuning.b2-anchors-v1', ...b2Anchors };
  }
  return null;
}

export const groqProfileSchema = z.strictObject({
  model: z.literal('openai/gpt-oss-20b'),
  maxInputTokens: z.int().positive(),
  maxCompletionTokens: z.int().positive(),
});
export const durableManifestSchema = z.strictObject({
  datasetId: z.uuid(),
  campaignId: screeningQuotaIdSchema,
  labelManifestDigest: screeningRequestDigestSchema,
  inputDigest: z.literal(frozenInputs),
  profile: groqProfileSchema,
});
export const commandSchema = z.strictObject({
  target: z.literal('evaluation'),
  manifest: durableManifestSchema,
  logicalCommandId: screeningQuotaIdSchema,
  commandLimit: screeningBoundSchema,
});
export const durableManifestV3Schema = durableManifestSchema
  .extend({
    schemaVersion: z.literal(3),
    cohort: z.enum(['held-out', 'tuning']),
    inputDigest: screeningRequestDigestSchema,
    groupSize: z.literal([1, 2]),
    orderedCaseIds: screeningQuotaIdSchema
      .array()
      .min(1)
      .max(pinnedCohorts.tuning.size)
      .optional(),
  })
  .refine((manifest) => selectDurableCatalog(manifest) !== null);
export const commandV3Schema = commandSchema.extend({
  manifest: durableManifestV3Schema,
});
export const offlineCapabilitySchema = z.strictObject({
  role: z.literal('evaluation'),
  mode: z.literal('controlled_offline'),
  freeOnly: z.literal(true),
  datasetId: z.uuid(),
  campaignId: screeningQuotaIdSchema,
  scopeId: screeningQuotaIdSchema,
  ledgerGeneration: screeningQuotaIdSchema,
  validFromMs: screeningQuotaTimeSchema,
  expiresAtMs: screeningQuotaTimeSchema,
  profile: groqProfileSchema,
});

const meterSchema = z
  .strictObject({
    id: screeningQuotaIdSchema,
    unit: z.enum(screeningMeterUnits),
    startsAtMs: screeningQuotaTimeSchema,
    endsAtMs: screeningQuotaTimeSchema,
    safetyMargin: z.int().nonnegative(),
  })
  .refine(({ startsAtMs, endsAtMs }) => startsAtMs < endsAtMs);

const liveCapabilityBase = offlineCapabilitySchema
  .extend({
    mode: z.literal('live_integration'),
    issuedAtMs: screeningQuotaTimeSchema,
    origin: z.literal('https://api.groq.com'),
    path: z.literal('/openai/v1/chat/completions'),
    credentialRef: z.literal('GROQ_API_KEY'),
    credentialSha256: screeningRequestDigestSchema,
    approval: screeningQuotaIdSchema,
    freeOnlyEvidence: screeningQuotaIdSchema,
    exclusiveScopeEvidence: screeningQuotaIdSchema,
    meteringEvidence: screeningQuotaIdSchema,
    clockPolicy: z.literal('verified_utc'),
  })
  .refine(
    ({ issuedAtMs, validFromMs, expiresAtMs }) =>
      issuedAtMs <= validFromMs && validFromMs < expiresAtMs,
  );

export const liveCapabilitySchema = liveCapabilityBase.safeExtend({
  tokenPolicy: z.literal('prompt_plus_counted_generation'),
  meters: meterSchema.array().min(1).max(32).refine(hasScreeningMeterCoverage),
});

export const capabilitySchema = z.discriminatedUnion('mode', [
  offlineCapabilitySchema,
  liveCapabilitySchema,
]);
const versionedCapabilityFields = {
  schemaVersion: z.literal(3),
  campaignDigest: screeningRequestDigestSchema,
};
export const offlineCapabilityV3Schema = offlineCapabilitySchema.extend(
  versionedCapabilityFields,
);
export const liveCapabilityV3Schema = liveCapabilityBase.safeExtend({
  ...versionedCapabilityFields,
  tokenPolicy: z.literal([
    'prompt_plus_counted_generation',
    'estimated_prompt_plus_counted_generation',
  ]),
  meters: z
    .union([
      meterSchema,
      meterSchema.safeExtend(screeningLocalAuthorizationFields),
    ])
    .array()
    .min(1)
    .max(32)
    .refine(hasScreeningMeterCoverage)
    .refine(hasConsistentScreeningLocalAuthorization),
});
export const capabilityV3Schema = z.discriminatedUnion('mode', [
  offlineCapabilityV3Schema,
  liveCapabilityV3Schema,
]);

type EvaluationCapability =
  z.output<typeof capabilitySchema> | z.output<typeof capabilityV3Schema>;

export function matchesAllowance(
  capability: EvaluationCapability,
  allowance: ScreeningAllowance,
) {
  if (
    !screeningAllowanceSchema.safeParse(allowance).success ||
    allowance.scopeId !== capability.scopeId ||
    allowance.generation !== capability.ledgerGeneration
  ) {
    return false;
  }
  const prospectiveLive =
    capability.mode === 'live_integration' && 'schemaVersion' in capability;
  if (
    !prospectiveLive &&
    allowance.meters.some(
      ({ localAuthorizationId }) => localAuthorizationId !== undefined,
    )
  ) {
    return false;
  }
  if (capability.mode === 'controlled_offline') {
    return true;
  }
  return (
    allowance.meters.length === capability.meters.length &&
    capability.meters.every((required) =>
      allowance.meters.some((meter) =>
        sameScreeningMeterIdentity(meter, required),
      ),
    )
  );
}

export function durableCampaignDigest(
  manifest: DurableScreeningCommand['manifest'],
  instructionVersion: string,
) {
  return hashIngestionJson([
    'b1-controlled-evaluation-v1',
    manifest,
    instructionVersion,
  ]);
}
export function durableCampaignDigestV3(manifest: DurableScreeningManifestV3) {
  return durableCampaignDigest(manifest, screeningInstructionVersionV3);
}

export async function boundedEffect<T>(
  effect: () => Promise<T>,
  signal: AbortSignal,
  milliseconds = 5_000,
): Promise<T> {
  if (signal.aborted || milliseconds <= 0 || !Number.isFinite(milliseconds)) {
    throw new Error('Evaluation effect expired');
  }
  const stopped = Promise.withResolvers<never>();
  const stop = () => {
    stopped.reject(new Error('Evaluation effect expired'));
  };
  const timer = setTimeout(stop, Math.ceil(milliseconds));
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([effect(), stopped.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export const workCutoff = (lease: ScreeningLease) =>
  Math.min(lease.expiresAtMs, lease.commandDeadlineMs - 5_000);

export function dispatchWindow(
  admission: {
    capability: EvaluationCapability;
    isCurrent: () => boolean;
  },
  lease: ScreeningLease,
  effects: DurableScreeningEffects,
) {
  const { capability } = admission;
  const { now, signal } = effects;
  const commandCutoff = workCutoff(lease);
  const digest = hashIngestionJson(capability);
  const schema =
    'schemaVersion' in capability ? capabilityV3Schema : capabilitySchema;
  let credential: string | undefined;
  const isCurrent = () => admission.isCurrent() && now() < commandCutoff;
  return {
    isCurrent,
    commandCutoff,
    recheck: async (deadline = commandCutoff) => {
      if (!isCurrent()) {
        return false;
      }
      try {
        const current = schema.safeParse(
          await boundedEffect(
            effects.verifyCapability,
            signal,
            Math.min(5_000, deadline - now()),
          ),
        );
        return (
          current.success &&
          hashIngestionJson(current.data) === digest &&
          now() < deadline &&
          isCurrent()
        );
      } catch {
        return false;
      }
    },
    pace: async (delay: number) => {
      if (
        delay < 0 ||
        delay > 1_000 ||
        now() + delay >= commandCutoff ||
        !isCurrent()
      ) {
        return false;
      }
      if (delay > 0) {
        await boundedEffect(
          () => effects.wait(delay, signal),
          signal,
          Math.min(5_000, commandCutoff - now()),
        );
      }
      return isCurrent();
    },
    getCredential: async (deadline: number) => {
      if (credential === undefined) {
        const candidate = await boundedEffect(
          effects.loadCredential,
          signal,
          Math.min(5_000, deadline - now()),
        );
        if (
          capability.mode === 'live_integration' &&
          createHash('sha256').update(candidate, 'utf8').digest('hex') !==
            capability.credentialSha256
        ) {
          return null;
        }
        credential = candidate;
      }
      return credential;
    },
  };
}

export async function getAdmission(
  input: DurableScreeningCommand,
  effects: DurableScreeningEffects,
) {
  const command = commandSchema.safeParse(input);
  if (!command.success || effects.signal.aborted) {
    return null;
  }
  const capability = capabilitySchema.safeParse(
    await boundedEffect(effects.verifyCapability, effects.signal),
  );
  return capability.success
    ? checkAdmission(command.data, capability.data, effects)
    : null;
}

export async function getAdmissionV3(
  input: unknown,
  effects: DurableScreeningEffects,
) {
  const command = commandV3Schema.safeParse(input);
  if (!command.success || effects.signal.aborted) {
    return null;
  }
  const capability = capabilityV3Schema.safeParse(
    await boundedEffect(effects.verifyCapability, effects.signal),
  );
  if (
    !capability.success ||
    capability.data.campaignDigest !==
      durableCampaignDigestV3(command.data.manifest)
  ) {
    return null;
  }
  return checkAdmission(command.data, capability.data, effects);
}

async function checkAdmission<
  C extends z.output<typeof commandSchema> | z.output<typeof commandV3Schema>,
  A extends EvaluationCapability,
>(command: C, capability: A, effects: DurableScreeningEffects) {
  const { manifest } = command;
  if (
    capability.datasetId !== manifest.datasetId ||
    capability.campaignId !== manifest.campaignId ||
    hashIngestionJson(capability.profile) !==
      hashIngestionJson(manifest.profile)
  ) {
    return null;
  }
  const admittedAt = effects.utcNow();
  const isCurrent = () => {
    const utc = effects.utcNow();
    return (
      Number.isSafeInteger(utc) &&
      utc >= admittedAt &&
      utc >= capability.validFromMs &&
      utc < capability.expiresAtMs &&
      !effects.signal.aborted
    );
  };
  if (!isCurrent()) {
    return null;
  }
  const target = await boundedEffect(effects.verifyTarget, effects.signal);
  if (
    target?.role !== 'evaluation' ||
    target.datasetId !== manifest.datasetId ||
    !isCurrent()
  ) {
    return null;
  }
  const { config } = target;
  if (capability.mode === 'controlled_offline') {
    if (config.providerMode !== 'offline' || !effects.offlineTransport) {
      return null;
    }
  } else if (
    effects.offlineTransport ||
    config.environment !== 'local' ||
    config.providerMode !== 'live_integration' ||
    !config.aiBudget ||
    command.commandLimit.requests > config.aiBudget.maxRequestsPerRun ||
    command.commandLimit.combinedTokens > config.aiBudget.maxTokensPerRun
  ) {
    return null;
  }
  return {
    command,
    capability,
    target,
    isCurrent,
  };
}

export async function admittedInputs(
  effects: DurableScreeningEffects,
  deadlineMs: number,
  manifest?: DurableScreeningManifestV3,
) {
  const input = await boundedEffect(
    () => effects.readInputs(deadlineMs),
    effects.signal,
    deadlineMs - effects.now(),
  );
  if (effects.now() >= deadlineMs) {
    return null;
  }
  const profile = candidateProfileSchema.safeParse(input.profile);
  const inputs = evaluationInputsSchema.safeParse(input.inputs);
  const cohort = manifest?.cohort ?? 'held-out';
  const pinned = selectDurableCatalog(manifest);
  if (
    !pinned ||
    !profile.success ||
    !inputs.success ||
    inputs.data.cohort !== cohort ||
    inputs.data.cases.length !== pinned.size ||
    hashIngestionJson(profile.data) !== frozenProfile ||
    hashIngestionJson(inputs.data) !== pinned.inputs
  ) {
    return null;
  }
  const { orderedCaseIds } = manifest ?? {};
  if (!orderedCaseIds) {
    return { profile: profile.data, inputs: inputs.data };
  }
  const cases = [];
  for (const id of orderedCaseIds) {
    const entry = inputs.data.cases.find(({ caseId }) => caseId === id);
    if (!entry) {
      return null;
    }
    cases.push(entry);
  }
  return { profile: profile.data, inputs: { ...inputs.data, cases } };
}
