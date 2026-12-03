import type {
  ScreeningAllowance,
  ScreeningBasisIdentityV1,
  ScreeningCharge,
  ScreeningDecisionV2,
  ScreeningMeterWindow,
  ScreeningOutcome,
} from '@job-scout/core';
import type { RuntimeConfig } from '@job-scout/core';
import type { TransactionIo } from '../ingestion/contracts.ts';

export interface ScreeningTarget {
  readonly role: 'fixtures' | 'evaluation';
  readonly config: RuntimeConfig;
  readonly datasetId: string;
  readonly store: {
    readonly processId: string;
    readonly volumeId: string;
    readonly hubUrl: string;
    readonly continuity: 'current' | 'reset' | 'restored';
  };
}

export interface ScreeningRepositoryControls {
  readonly now: () => number;
  readonly utcNow: () => number;
  readonly signal: AbortSignal;
  readonly io?: TransactionIo;
}

export interface ScreeningWorkIdentity {
  readonly campaignId: string;
  readonly caseId: string;
  readonly campaignDigest: string;
  readonly caseDigest: string;
  readonly basis: ScreeningBasisIdentityV1;
  readonly requestDigest: string;
}

export interface ScreeningLease {
  readonly token: string;
  readonly generation: number;
  readonly logicalCommandId: string;
  readonly expiresAtMs: number;
  readonly commandDeadlineMs: number;
}

export type ScreeningMutation<T = undefined> =
  | { readonly kind: 'confirmed'; readonly value: T }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'uncertain' };

export interface ScreeningAttempt {
  readonly id: string;
  readonly ordinal: number;
  readonly logicalCommandId: string;
  readonly state: 'reserved' | 'authorized' | 'settled';
  readonly charge: ScreeningCharge;
  readonly settlement?: ScreeningSettlement | undefined;
  readonly authorizationUntilMs?: number | undefined;
}

interface ScreeningSettlementEvidence {
  readonly delivery: 'unsent' | 'possible' | 'responded';
  readonly usage: ScreeningCharge | null;
  readonly partialUsage?:
    Partial<Record<keyof ScreeningCharge, number | undefined>> | undefined;
  readonly validatedResponse?: boolean | undefined;
  readonly rawOutcome: ScreeningOutcome | null;
  readonly retryAfterMs?: number | undefined;
  readonly observedStart?: boolean | undefined;
  readonly receiptDigest?: string | undefined;
  readonly conservativeCharge?: ScreeningCharge | undefined;
}

export type ScreeningSettlement = ScreeningSettlementEvidence &
  (
    | { readonly kind: 'accepted'; readonly decision: ScreeningDecisionV2 }
    | {
        readonly kind:
          'refused' | 'retryable' | 'permanent' | 'rate_limited' | 'cancelled';
      }
  );

export interface ScreeningWorkRow {
  readonly identity: ScreeningWorkIdentity;
  readonly attempts: readonly ScreeningAttempt[];
  readonly accepted: ScreeningDecisionV2 | null;
  readonly nextEligibleAtMs: number | null;
  readonly quotaDeferred?: true | undefined;
}

interface ScreeningMutationInput {
  readonly operationId: string;
  readonly lease: ScreeningLease;
}

export interface ScreeningRepository {
  acquire(input: {
    readonly operationId: string;
    readonly ownerToken: string;
    readonly logicalCommandId: string;
    readonly commandLimit: ScreeningCharge;
  }): Promise<ScreeningMutation<ScreeningLease>>;
  close(input: ScreeningMutationInput): Promise<ScreeningMutation>;
  recoverAllowance(input: {
    readonly operationId: string;
    readonly allowance: ScreeningAllowance;
    readonly verify: () => Promise<boolean>;
  }): Promise<ScreeningMutation>;
  readAllowance(scopeId: string): Promise<ScreeningAllowance | null>;
  registerWork(
    input: ScreeningMutationInput & {
      readonly identity: ScreeningWorkIdentity;
    },
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  readCase(
    identity: Pick<ScreeningWorkIdentity, 'campaignId' | 'caseId'>,
  ): Promise<ScreeningWorkRow | null>;
  claimAndReserve(
    input: ScreeningMutationInput & {
      readonly identity: ScreeningWorkIdentity;
      readonly scopeId: string;
      readonly ledgerGeneration: string;
      readonly charge: ScreeningCharge;
      readonly meterPolicy?: readonly (Omit<
        ScreeningMeterWindow,
        'remaining'
      > & { safetyMargin: number })[];
    },
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  markDispatchAuthorized(
    input: ScreeningMutationInput & {
      readonly identity: ScreeningWorkIdentity;
      readonly attemptId: string;
      readonly deadlineMs?: number;
    },
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  confirmDispatch(input: {
    readonly lease: ScreeningLease;
    readonly identity: ScreeningWorkIdentity;
    readonly attemptId: string;
    readonly scopeId: string;
    readonly ledgerGeneration: string;
    readonly deadlineMs?: number;
  }): Promise<boolean>;
  settleAttempt(
    input: ScreeningMutationInput & {
      readonly identity: ScreeningWorkIdentity;
      readonly attemptId: string;
      readonly settlement: ScreeningSettlement;
      readonly publicationAllowed?: () => boolean;
    },
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  dispose(): Promise<void>;
}
