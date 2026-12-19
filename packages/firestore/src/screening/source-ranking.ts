import type {
  IngestedVacancy,
  RankingDecisionsRequest,
  SourceHealth,
} from '@job-scout/core';
import type { OperationCost } from '../ingestion/contracts.ts';
import type {
  DecisionsCaseReadback,
  FixtureSourceAuthority,
  ScreeningRepositoryControls,
  ScreeningTarget,
  SourceRankingMember,
} from './contracts.ts';
export type {
  FixtureSourceAuthority,
  SourceRankingMember,
} from './contracts.ts';

export interface SourceRankingCandidate {
  readonly vacancy: IngestedVacancy;
  readonly health: SourceHealth;
  readonly authority: FixtureSourceAuthority | null;
}

export interface SourceRankingSlice {
  readonly candidates: readonly SourceRankingCandidate[];
  readonly continuation: string | null;
}

export interface SourceRankingAccess {
  readonly deadlineMs: number;
  readonly remaining: OperationCost;
}

export interface SourceRankingReadback {
  readonly applicability: SourceRankingMember;
  readonly generating: DecisionsCaseReadback;
  readonly request: RankingDecisionsRequest;
}

export interface SourceRankingRepository {
  listCandidates(
    input: SourceRankingAccess & {
      readonly limit: number;
      readonly continuation: string | null;
    },
  ): Promise<SourceRankingSlice>;
  recordFixtureAuthority(authority: FixtureSourceAuthority): Promise<void>;
  readCurrentRank(
    input: SourceRankingAccess & { readonly member: SourceRankingMember },
  ): Promise<SourceRankingReadback | null>;
  cleanDerivatives(
    input: SourceRankingAccess & {
      readonly limit: number;
      readonly continuation: string | null;
    },
  ): Promise<{
    readonly kind: 'verified' | 'incomplete' | 'corrupt';
    readonly continuation: string | null;
  }>;
}

export function createSourceRankingRepository(
  _target: ScreeningTarget,
  _controls: ScreeningRepositoryControls,
): SourceRankingRepository {
  throw new Error('Pending Firestore source ranking repository');
}
