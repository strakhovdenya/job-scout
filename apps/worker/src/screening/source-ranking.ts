import type { GroqOfflineTransport } from '@job-scout/agent';
import type {
  CandidateProfileV1,
  RankingResultV1,
  ScreeningCharge,
  SourceIdentity,
} from '@job-scout/core';
import type {
  ScreeningRepositoryControls,
  SourceRankingBudget,
  SourceRankingRepository,
} from '@job-scout/firestore';

export interface SourceRankingCommand {
  readonly datasetId: string;
  readonly sessionId: string;
  readonly logicalCommandId: string;
  readonly scopeId: string;
  readonly ledgerGeneration: string;
  readonly profile: CandidateProfileV1;
  readonly maxInputTokens: number;
  readonly limit: number;
  readonly remaining: ScreeningCharge;
  readonly storage: SourceRankingBudget;
  readonly deadlineMs: number;
  readonly continuation: string | null;
}

export interface SourceRankingEffects extends ScreeningRepositoryControls {
  readonly repository: SourceRankingRepository;
  readonly offlineTransport: GroqOfflineTransport;
  readonly loadCredential: () => Promise<string>;
  readonly wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

export type SourceRankingOutcome =
  | {
      readonly identity: SourceIdentity;
      readonly kind: 'new' | 'reused';
      readonly rank: RankingResultV1;
    }
  | {
      readonly identity: SourceIdentity;
      readonly kind: 'unranked';
      readonly reason: string;
    };

export interface SourceRankingRun {
  readonly members: readonly SourceRankingOutcome[];
  readonly continuation: string | null;
  readonly omitted: boolean;
  readonly held: number;
}

export function runSourceRanking(
  _command: SourceRankingCommand,
  _effects: SourceRankingEffects,
): Promise<SourceRankingRun> {
  throw new Error('Issue #43 source ranking Worker invocation is pending');
}
