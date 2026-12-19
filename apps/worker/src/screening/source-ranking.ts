import type {
  CandidateProfileV1,
  DecisionsProof,
  ScreeningCharge,
} from '@job-scout/core';
import type {
  DecisionsAuthorize,
  ScreeningMutation,
  ScreeningRepository,
  SourceRankingAccess,
  SourceRankingRepository,
} from '@job-scout/firestore';
import type {
  DecisionsCapability,
  DecisionsEffects,
} from './ranking-evaluation-contracts.ts';

export interface SourceRankingCommand extends SourceRankingAccess {
  readonly datasetId: string;
  readonly logicalCommandId: string;
  readonly profile: CandidateProfileV1;
  readonly collectionDeferred: boolean;
  readonly itemLimit: number;
  readonly commandLimit: ScreeningCharge;
  readonly continuation: string | null;
}

export interface SourceRankingEffects extends Pick<
  DecisionsEffects,
  'now' | 'utcNow' | 'signal' | 'offlineTransport' | 'loadCredential' | 'wait'
> {
  readonly source: Omit<SourceRankingRepository, 'recordFixtureAuthority'>;
  readonly screening: Pick<
    ScreeningRepository,
    | 'acquire'
    | 'close'
    | 'readAllowance'
    | 'registerWork'
    | 'readCase'
    | 'claimAndReserve'
    | 'confirmDispatch'
    | 'settleAttempt'
  > & {
    markDispatchAuthorized(
      input: DecisionsAuthorize,
    ): Promise<ScreeningMutation<DecisionsProof>>;
  };
  readonly capability: Omit<DecisionsCapability, 'role'> & {
    readonly role: 'fixtures';
  };
}

export interface SourceRankingResult {
  readonly ranked: readonly {
    readonly recordId: string;
    readonly priority: number;
    readonly reused: boolean;
  }[];
  readonly unranked: readonly {
    readonly recordId: string;
    readonly reason: string;
    readonly nextEligibleAtMs?: number;
  }[];
  readonly unavailable: number;
  readonly omitted: boolean;
  readonly continuation: string | null;
}

export function runSourceRanking(
  _command: SourceRankingCommand,
  _effects: SourceRankingEffects,
): Promise<SourceRankingResult> {
  throw new Error('Pending Worker source ranking invocation');
}
