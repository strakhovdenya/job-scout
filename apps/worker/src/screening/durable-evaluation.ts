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
import type {
  EvaluationAdjudicationV1,
  EvaluationInputsV1,
  EvaluationLabelsV1,
} from './evaluation-catalog-contracts.ts';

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
  readonly readInputs: () => Promise<{
    readonly profile: unknown;
    readonly inputs: EvaluationInputsV1;
  }>;
  readonly loadCredential: () => Promise<string>;
  readonly wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
  readonly offlineTransport?: GroqOfflineTransport;
}

export interface DurableScreeningTrace {
  readonly campaignId: string;
  readonly labelManifestDigest: string;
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
    }
  | { readonly kind: 'refused'; readonly reason: string };

export function runDurableScreeningEvaluation(
  _command: DurableScreeningCommand,
  _effects: DurableScreeningEffects,
): Promise<DurableScreeningRun> {
  throw new Error('B1 Session 1 scaffold: runDurableScreeningEvaluation');
}

export function scoreDurableScreeningEvaluation(
  _trace: DurableScreeningTrace,
  _labels: EvaluationLabelsV1,
  _adjudication: EvaluationAdjudicationV1,
): DurableScreeningScore {
  throw new Error('B1 Session 1 scaffold: scoreDurableScreeningEvaluation');
}
