import type {
  IngestedVacancy,
  RankingProof,
  SourceIdentity,
} from '@job-scout/core';
import type { DocumentReference, Firestore } from '@google-cloud/firestore';
import type {
  RankingAuthorize,
  RankingCaseReadback,
  RankingConfirm,
  RankingRead,
  RankingRegister,
  RankingReserve,
  RankingSettle,
  ScreeningMutation,
  ScreeningMutationInput,
  ScreeningRepository,
  ScreeningRepositoryControls,
  ScreeningTarget,
} from './contracts.ts';

export interface SourceRankingBinding {
  readonly identity: SourceIdentity;
  readonly revision: number;
  readonly contentHash: string;
  readonly provenance: string;
  readonly policyRevision: string;
}

export interface SourceRankingAuthority {
  readonly member: SourceRankingBinding;
  readonly state: 'active' | 'unavailable' | 'pending';
  readonly providerCheckedAt: string;
  readonly receivedAt: string;
}

export interface SourceRankingPolicy {
  readonly policyRevision: string;
  readonly maxRetainedRecords: number;
  readonly retentionMs: number;
  readonly allowOfflineRanking: boolean;
}

export interface SourceRankingBudget {
  readonly reads: number;
  readonly writes: number;
  readonly deletes: number;
}

export interface SourceRankingAuthorityStore {
  reference(db: Firestore, identity: SourceIdentity): DocumentReference;
  decode(value: unknown): SourceRankingAuthority;
}

export interface SourceRankingSelection {
  readonly members: readonly IngestedVacancy[];
  readonly continuation: string | null;
  readonly omitted: boolean;
}

export interface SourceRankingApplicability {
  readonly current: SourceRankingBinding;
  readonly freshUntilMs: number;
}

export interface SourceRankingReadback {
  readonly work: RankingCaseReadback;
  readonly applicability: SourceRankingApplicability | null;
}

export interface SourceRankingInventory {
  readonly workKeys: readonly string[];
  readonly attemptIds: readonly string[];
  readonly operationKeys: readonly string[];
  readonly commandKeys: readonly string[];
  readonly authorityPresent: boolean;
}

type WithSource<T> = T & { readonly expected: SourceRankingAuthority };

export interface SourceRankingRepository {
  readonly screening: ScreeningRepository;
  select(input: {
    readonly continuation: string | null;
    readonly limit: number;
    readonly maxReads: number;
    readonly deadlineMs: number;
  }): Promise<SourceRankingSelection>;
  readAuthority(
    member: SourceRankingBinding,
  ): Promise<SourceRankingAuthority | null>;
  readCurrent(
    input: WithSource<RankingRead>,
  ): Promise<SourceRankingReadback | null>;
  rebind(
    input: WithSource<RankingRegister>,
  ): Promise<ScreeningMutation<SourceRankingApplicability>>;
  register(
    input: WithSource<RankingRegister> & {
      readonly maintenanceBudget: SourceRankingBudget;
    },
  ): Promise<ScreeningMutation<RankingProof>>;
  reserve(
    input: WithSource<RankingReserve>,
  ): Promise<ScreeningMutation<RankingProof>>;
  authorize(
    input: WithSource<RankingAuthorize>,
  ): Promise<ScreeningMutation<RankingProof>>;
  confirm(input: WithSource<RankingConfirm>): Promise<boolean>;
  settle(
    input: WithSource<RankingSettle>,
  ): Promise<ScreeningMutation<RankingProof>>;
  inventory(
    identity: SourceIdentity,
    maxReads: number,
  ): Promise<SourceRankingInventory | null>;
  cleanup(
    input: ScreeningMutationInput & {
      readonly identity: SourceIdentity;
      readonly budget: SourceRankingBudget;
      readonly deadlineMs: number;
    },
  ): Promise<ScreeningMutation<'complete' | 'incomplete'>>;
}

export function createSourceRankingRepository(
  _target: ScreeningTarget,
  _controls: ScreeningRepositoryControls,
  _policy: SourceRankingPolicy,
  _authority: SourceRankingAuthorityStore,
): SourceRankingRepository {
  throw new Error('Issue #43 source ranking repository is pending');
}
