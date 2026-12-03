import {
  candidateProfileSchema,
  hashIngestionJson,
  screeningBoundSchema,
  screeningMeterUnits,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  type ScreeningAllowance,
} from '@job-scout/core';
import { z } from 'zod';
import { evaluationInputsSchema } from '../evaluation-catalog-contracts.ts';
import type {
  DurableScreeningCommand,
  DurableScreeningEffects,
} from './contracts.ts';

const frozenProfile =
  '1e63e2a1eea26f35e19f0517c348427d7eee42c6691c1ee9775fe73a1bc02eca';
const frozenInputs =
  '9f1a85f995c29daa7da75318a6b2674e76c89df32e892ff7fa7bd08f8f207380';
export const frozenLabels =
  'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5';
export const frozenAdjudication =
  '31a64696af4b8d3d44982975e7695e4a4bc9688a194a9875954b716e3df81583';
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

export const liveCapabilitySchema = offlineCapabilitySchema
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
    tokenPolicy: z.literal('prompt_plus_counted_generation'),
    meters: meterSchema.array().min(1).max(32),
  })
  .refine(
    ({ issuedAtMs, validFromMs, expiresAtMs, meters }) =>
      issuedAtMs <= validFromMs &&
      validFromMs < expiresAtMs &&
      new Set(meters.map(({ id }) => id)).size === meters.length &&
      screeningMeterUnits.every((unit) =>
        meters.some((meter) => meter.unit === unit),
      ),
  );

export const capabilitySchema = z.discriminatedUnion('mode', [
  offlineCapabilitySchema,
  liveCapabilitySchema,
]);

export function matchesAllowance(
  capability: z.output<typeof capabilitySchema>,
  allowance: ScreeningAllowance,
) {
  if (
    allowance.scopeId !== capability.scopeId ||
    allowance.generation !== capability.ledgerGeneration
  ) {
    return false;
  }
  if (capability.mode === 'controlled_offline') {
    return true;
  }
  return (
    allowance.meters.length === capability.meters.length &&
    capability.meters.every((required) =>
      allowance.meters.some(
        (meter) =>
          meter.id === required.id &&
          meter.unit === required.unit &&
          meter.startsAtMs === required.startsAtMs &&
          meter.endsAtMs === required.endsAtMs,
      ),
    )
  );
}

export function durableCampaignDigest(
  manifest: z.output<typeof durableManifestSchema>,
  instructionVersion: string,
) {
  return hashIngestionJson([
    'b1-controlled-evaluation-v1',
    manifest,
    instructionVersion,
  ]);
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

export async function getAdmission(
  input: DurableScreeningCommand,
  effects: DurableScreeningEffects,
) {
  const command = commandSchema.safeParse(input);
  if (!command.success || effects.signal.aborted) {
    return null;
  }
  const { manifest } = command.data;
  const capability = capabilitySchema.safeParse(
    await boundedEffect(effects.verifyCapability, effects.signal),
  );
  if (
    !capability.success ||
    capability.data.datasetId !== manifest.datasetId ||
    capability.data.campaignId !== manifest.campaignId ||
    hashIngestionJson(capability.data.profile) !==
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
      utc >= capability.data.validFromMs &&
      utc < capability.data.expiresAtMs &&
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
  if (capability.data.mode === 'controlled_offline') {
    if (config.providerMode !== 'offline' || !effects.offlineTransport) {
      return null;
    }
  } else if (
    effects.offlineTransport ||
    config.environment !== 'local' ||
    config.providerMode !== 'live_integration' ||
    !config.aiBudget ||
    command.data.commandLimit.requests > config.aiBudget.maxRequestsPerRun ||
    command.data.commandLimit.combinedTokens > config.aiBudget.maxTokensPerRun
  ) {
    return null;
  }
  return {
    command: command.data,
    capability: capability.data,
    target,
    isCurrent,
  };
}

export async function admittedInputs(
  effects: DurableScreeningEffects,
  deadlineMs: number,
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
  if (
    !profile.success ||
    !inputs.success ||
    inputs.data.cohort !== 'held-out' ||
    inputs.data.cases.length !== 60 ||
    hashIngestionJson(profile.data) !== frozenProfile ||
    hashIngestionJson(inputs.data) !== frozenInputs
  ) {
    return null;
  }
  return { profile: profile.data, inputs: inputs.data };
}
