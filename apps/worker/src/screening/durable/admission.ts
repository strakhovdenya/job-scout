import {
  candidateProfileSchema,
  hashIngestionJson,
  screeningBoundSchema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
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
export const capabilitySchema = z.strictObject({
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
  const effective = AbortSignal.any([
    signal,
    AbortSignal.timeout(Math.ceil(milliseconds)),
  ]);
  const stopped = Promise.withResolvers<never>();
  const stop = () => {
    stopped.reject(new Error('Evaluation effect expired'));
  };
  effective.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([effect(), stopped.promise]);
  } finally {
    effective.removeEventListener('abort', stop);
  }
}

export async function getAdmission(
  input: DurableScreeningCommand,
  effects: DurableScreeningEffects,
) {
  const command = commandSchema.safeParse(input);
  if (!command.success || !effects.offlineTransport || effects.signal.aborted) {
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
    target.config.providerMode !== 'offline' ||
    !isCurrent()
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

export async function admittedInputs(effects: DurableScreeningEffects) {
  const input = await boundedEffect(effects.readInputs, effects.signal);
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
