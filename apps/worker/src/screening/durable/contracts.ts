import type {
  GroqOfflineTransport,
  GroqScreeningProfile,
} from '@job-scout/agent';
import type {
  ScreeningBasisIdentityV1,
  ScreeningCharge,
  ScreeningMeterUnit,
  ScreeningMeterWindow,
  ScreeningOutcome,
} from '@job-scout/core';
import type {
  ScreeningAttemptV3,
  ScreeningRepositoryControls,
  ScreeningTarget,
  ScreeningWorkRow,
  ScreeningWorkRowV3,
} from '@job-scout/firestore';
import type {
  EvaluationInputsV1,
  EvaluationLabelsV1,
} from '../evaluation-catalog-contracts.ts';
import type {
  EvaluationAdjudicationV3,
  EvaluationScoreV3,
} from '../evaluation-contracts-v3.ts';
import type { scoreDurableProjection } from '../evaluation-scoring.ts';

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
  // Admission validates the input reservation basis for the capability version.
  readonly tokenPolicy?: string;
  readonly schemaVersion?: 3;
  readonly campaignDigest?: string;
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
    readonly unrepresentableUsage?: {
      readonly known: readonly ScreeningMeterUnit[];
      readonly conservative: readonly ScreeningMeterUnit[];
    };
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

export interface DurableScreeningManifestV3 extends DurableScreeningManifest {
  readonly schemaVersion: 3;
  readonly cohort: 'held-out' | 'tuning';
  readonly groupSize: 1 | 2;
  readonly orderedCaseIds?: readonly string[] | undefined;
}

export interface DurableScreeningCapabilityV3 extends DurableScreeningCapability {
  readonly schemaVersion: 3;
  readonly campaignDigest: string;
}

export interface DurableScreeningCommandV3 extends Omit<
  DurableScreeningCommand,
  'manifest'
> {
  readonly manifest: DurableScreeningManifestV3;
}

type CaseAdjudicationV3 = EvaluationAdjudicationV3['cases'][number];

export interface DurableEvaluationAdjudicationV3 {
  readonly schemaVersion: 3;
  readonly campaignDigest: string;
  readonly cases: readonly {
    readonly caseId: string;
    readonly basis: ScreeningBasisIdentityV1;
    readonly omissions: CaseAdjudicationV3['omissions'];
    readonly observations: readonly (Pick<
      CaseAdjudicationV3,
      'criticalFacts' | 'links'
    > & {
      readonly attemptId: string;
      readonly position: number;
      readonly technical: CaseAdjudicationV3['claims'];
    })[];
  }[];
}

export interface DurableScreeningTraceV3 {
  readonly schemaVersion: 3;
  readonly mode: 'controlled_offline' | 'live_integration';
  readonly manifest: DurableScreeningManifestV3;
  readonly campaignDigest: string;
  readonly revision: string;
  readonly cases: readonly {
    readonly caseId: string;
    readonly disposition: DurableOutcome;
    readonly work: ScreeningWorkRowV3 | null;
  }[];
  readonly attempts: readonly ScreeningAttemptV3[];
}

export type DurableScreeningRunV3 =
  | { readonly kind: 'completed'; readonly trace: DurableScreeningTraceV3 }
  | { readonly kind: 'refused'; readonly reason: string };

export type DurableScreeningScoreV3 =
  | {
      readonly kind: 'scored';
      readonly quality: Omit<EvaluationScoreV3, 'mode'> & {
        readonly mode: DurableScreeningTraceV3['mode'];
      };
    }
  | { readonly kind: 'refused'; readonly reason: string };

export type DurableEvaluationLabelsV3 = EvaluationLabelsV1;
