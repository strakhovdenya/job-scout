import type {
  GroqOfflineTransport,
  LiveDecisionsTransport,
} from '@job-scout/agent';
import {
  rankingPins,
  rankingDecisionsInputLimit,
  rankingDecisionsMeterBindingSchema,
  rankingDecisionsModel,
  rankingDecisionsPinFields,
  rankingDecisionsVersion,
  rankingVersion,
  screeningBoundSchema,
  screeningHash,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  type RankingAnalysisIdentityV1,
  type RankingDecisionsIdentity,
} from '@job-scout/core';
import type {
  ScreeningRepositoryControls,
  ScreeningTarget,
} from '@job-scout/firestore';
import { z } from 'zod';

const profile = z.strictObject({
  model: z.literal('openai/gpt-oss-120b'),
  maxInputTokens: z
    .int()
    .positive()
    .max(64 * 1024 + 512),
  maxCompletionTokens: z.literal(1_200),
});

export const rankingManifestSchema = z.strictObject({
  schemaVersion: z.literal(rankingVersion),
  cohort: z.literal('synthetic'),
  datasetId: z.uuid(),
  campaignId: screeningQuotaIdSchema,
  profile,
  profileDigest: screeningHash,
  inputDigest: screeningHash,
  labelManifestDigest: screeningHash,
  pins: z.strictObject({
    instruction: z.literal(rankingPins.instruction),
    instructionSha256: z.literal(rankingPins.instructionSha256),
    renderer: z.literal(rankingPins.renderer),
    wire: z.literal(rankingPins.wire),
    serializer: z.literal(rankingPins.serializer),
    verifier: z.literal(rankingPins.verifier),
    compatibility: z.literal(rankingPins.compatibility),
  }),
});

export const rankingCommandSchema = z.strictObject({
  manifest: rankingManifestSchema,
  target: z.literal('evaluation'),
  logicalCommandId: screeningQuotaIdSchema,
  commandLimit: screeningBoundSchema,
});

export const rankingCapabilitySchema = z.strictObject({
  schemaVersion: z.literal(rankingVersion),
  role: z.literal('evaluation'),
  mode: z.literal('controlled_offline'),
  freeOnly: z.literal(true),
  datasetId: z.uuid(),
  campaignId: screeningQuotaIdSchema,
  scopeId: screeningQuotaIdSchema,
  ledgerGeneration: screeningQuotaIdSchema,
  validFromMs: screeningQuotaTimeSchema,
  expiresAtMs: screeningQuotaTimeSchema,
  profile,
  campaignDigest: screeningHash,
});

export type RankingCommand = z.output<typeof rankingCommandSchema>;
export type RankingCapability = z.output<typeof rankingCapabilitySchema>;

const decisionsProfile = z.strictObject({
  model: z.literal(rankingDecisionsModel),
  maxInputTokens: z.int().positive().max(rankingDecisionsInputLimit),
  maxCompletionTokens: z.literal(0),
});
export const decisionsCommandSchema = rankingCommandSchema.extend({
  manifest: rankingManifestSchema.extend({
    schemaVersion: z.literal(rankingDecisionsVersion),
    profile: decisionsProfile,
    pins: z.strictObject(rankingDecisionsPinFields),
  }),
});
export const decisionsCapabilitySchema = rankingCapabilitySchema.extend({
  schemaVersion: z.literal(rankingDecisionsVersion),
  profile: decisionsProfile,
  meterBinding: rankingDecisionsMeterBindingSchema,
});
export type DecisionsCommand = z.output<typeof decisionsCommandSchema>;
export type DecisionsCapability = z.output<typeof decisionsCapabilitySchema>;
export type DecisionsTransportChoice =
  | {
      readonly offlineTransport: GroqOfflineTransport;
      readonly liveTransport?: never;
    }
  | {
      readonly offlineTransport?: never;
      readonly liveTransport: LiveDecisionsTransport;
    };
export interface DecisionsEffects extends Omit<
  RankingEffects,
  'verifyApplicability'
> {
  readonly verifyApplicability: (
    identity: RankingDecisionsIdentity,
  ) => Promise<boolean>;
}

export interface RankingEffects extends ScreeningRepositoryControls {
  readonly offlineTransport: GroqOfflineTransport;
  readonly verifyTarget: () => Promise<ScreeningTarget | null>;
  readonly verifyCapability: () => Promise<unknown>;
  readonly readInputs: (deadlineMs: number) => Promise<unknown>;
  readonly loadCredential: () => Promise<string>;
  readonly verifyApplicability: (
    identity: RankingAnalysisIdentityV1,
  ) => Promise<boolean>;
  readonly wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
}
