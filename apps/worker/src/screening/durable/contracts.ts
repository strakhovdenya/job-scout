import type {
  GroqOfflineTransport,
  GroqScreeningProfile,
} from '@job-scout/agent';
import type { ScreeningCharge, ScreeningOutcome } from '@job-scout/core';
import type {
  ScreeningRepositoryControls,
  ScreeningTarget,
  ScreeningWorkRow,
} from '@job-scout/firestore';
import type { EvaluationInputsV1 } from '../evaluation-catalog-contracts.ts';
import type { scoreDurableProjection } from '../evaluation-scoring.ts';
import type { ScreeningMeterWindow } from '@job-scout/core';

export type DurableOutcome =
  'accepted' | 'pending' | 'deferred' | 'refused' | 'unresolved' | 'missing';

export interface DurableScreeningManifest {
  readonly datasetId: string;
  readonly campaignId: string;
  readonly labelManifestDigest: string;
  readonly inputDigest: string;
  readonly profile: GroqScreeningProfile;
}

export interface DurableScreeningCapability {
  readonly role: 'fixtures' | 'evaluation';
  readonly datasetId: string;
  readonly campaignId: string;
  readonly scopeId: string;
  readonly ledgerGeneration: string;
  readonly profile: GroqScreeningProfile;
  readonly mode: 'controlled_offline' | 'live_integration';
  readonly freeOnly: boolean;
  readonly validFromMs: number;
  readonly expiresAtMs: number;
  readonly issuedAtMs?: number;
  readonly origin?: string;
  readonly path?: string;
  readonly credentialRef?: string;
  readonly credentialSha256?: string;
  readonly approval?: string;
  readonly freeOnlyEvidence?: string;
  readonly exclusiveScopeEvidence?: string;
  readonly meteringEvidence?: string;
  readonly clockPolicy?: string;
  readonly tokenPolicy?: string;
  readonly meters?: readonly (Omit<ScreeningMeterWindow, 'remaining'> & {
    safetyMargin: number;
  })[];
}

export interface DurableScreeningCommand {
  readonly target: string;
  readonly manifest: DurableScreeningManifest;
  readonly logicalCommandId: string;
  readonly commandLimit: ScreeningCharge;
}

export interface DurableScreeningEffects extends ScreeningRepositoryControls {
  readonly verifyTarget: () => Promise<ScreeningTarget | null>;
  readonly verifyCapability: () => Promise<DurableScreeningCapability | null>;
  readonly readInputs: (deadlineMs: number) => Promise<{
    readonly profile: unknown;
    readonly inputs: EvaluationInputsV1;
  }>;
  readonly loadCredential: () => Promise<string>;
  readonly wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly offlineTransport?: GroqOfflineTransport;
}

export interface DurableScreeningTrace {
  readonly manifest: DurableScreeningManifest;
  readonly instructionVersion: string;
  readonly campaignId: string;
  readonly labelManifestDigest: string;
  readonly inputDigest: string;
  readonly revision: string;
  readonly model: 'openai/gpt-oss-20b';
  readonly cases: readonly ScreeningWorkRow[];
  readonly metrics: {
    readonly logicalCases: number;
    readonly observedStarts: number;
    readonly possibleStarts: number;
    readonly additionalAttempts: number;
    readonly accepted: number;
    readonly incomplete: number;
    readonly known: ScreeningCharge;
    readonly conservative: ScreeningCharge;
    readonly outcomes: Readonly<Record<DurableOutcome, number>>;
    readonly firstRaw: Readonly<Record<ScreeningOutcome | 'unknown', number>>;
  };
}

export type DurableScreeningRun =
  | { readonly kind: 'completed'; readonly trace: DurableScreeningTrace }
  | { readonly kind: 'refused'; readonly reason: string };

export type DurableScreeningScore =
  | {
      readonly kind: 'scored';
      readonly raw: Record<ScreeningOutcome | 'unknown', number>;
      readonly rawDenominator: number;
      readonly validatedResponses: number;
      readonly accepted: number;
      readonly quality: NonNullable<ReturnType<typeof scoreDurableProjection>>;
    }
  | { readonly kind: 'refused'; readonly reason: string };
