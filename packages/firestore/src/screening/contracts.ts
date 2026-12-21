import type {
  DecisionsAttempt,
  DecisionsProof,
  DecisionsWorkRow,
  RankingAttempt,
  RankingIdentity,
  RankingProof,
  RankingReceipt,
  RankingRequestWitness,
  RankingSettlementObservation,
  RankingWorkRow,
  RankingDecisionsIdentity,
  RankingDecisionsMeterBinding,
  RankingDecisionsRequest,
  RankingDecisionsSpanMap,
  rankingDecisionsVersion,
  RankingDecisionsObservation,
  RankingDecisionsReceipt,
  rankingVersion,
} from '@job-scout/core';
import type {
  ScreeningAllowance,
  ScreeningBasisIdentityV1,
  ScreeningCharge,
  ScreeningDecisionV2,
  ScreeningMeterWindow,
  ScreeningMeterEvidenceV3,
  ScreeningMeterSettlementV3,
  ScreeningOutcome,
  ScreeningParticipantEvidenceV3,
  ScreeningPhysicalReceiptV3,
  ScreeningResultV3,
} from '@job-scout/core';
import type { RuntimeConfig, SourceIdentity } from '@job-scout/core';
import type { TransactionIo } from '../ingestion/contracts.ts';

export interface SourceRankingMember {
  readonly datasetId: string;
  readonly identity: SourceIdentity;
  readonly revision: number;
  readonly contentHash: string;
  readonly policyRevision: string;
}

export interface FixtureSourceAuthority {
  readonly member: SourceRankingMember;
  readonly permission: 'controlled_offline';
  readonly state: 'active' | 'pending' | 'withdrawn' | 'unavailable' | 'purged';
  readonly providerCheckedAt: string;
  readonly receivedAt: string;
}

export interface ScreeningTarget {
  readonly role: 'fixtures' | 'evaluation' | 'owner_first_test';
  readonly config: RuntimeConfig;
  readonly datasetId: string;
  readonly committedJobicyStatus?: {
    readonly policyRevision: string;
    readonly policyFingerprint: string;
    readonly validUntilMs: number;
  };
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
  readonly metering?: ScreeningMeterEvidenceV3 | undefined;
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

export interface ScreeningMutationInput {
  readonly operationId: string;
  readonly lease: ScreeningLease;
}

type HistoricalMutationInput = ScreeningMutationInput & {
  readonly schemaVersion?: never;
};

export interface ScreeningWorkIdentityV3 extends Omit<
  ScreeningWorkIdentity,
  'requestDigest'
> {
  readonly schemaVersion: 3;
}

export interface ScreeningParticipantBindingV3 {
  readonly identity: ScreeningWorkIdentityV3;
  readonly localId: string;
  readonly position: number;
}

export interface ScreeningGroupV3 {
  readonly members: readonly ScreeningParticipantBindingV3[];
  readonly requestDigest: string;
  readonly bodyDigest: string;
  readonly captureDigest: string;
  readonly descriptorDigest?: string | undefined;
}

export type ScreeningMemberDispositionV3 =
  'accepted' | 'missing' | 'invalid' | 'unsafe' | 'unresolved' | 'refused';

export interface ScreeningParticipationV3 {
  readonly attemptId: string;
  readonly position: number;
  readonly localId: string;
  readonly ordinal: number;
  readonly logicalCommandId: string;
  readonly disposition?: ScreeningMemberDispositionV3;
  readonly observation?: ScreeningParticipantEvidenceV3;
}

export interface ScreeningWorkRowV3 {
  readonly identity: ScreeningWorkIdentityV3;
  readonly participations: readonly ScreeningParticipationV3[];
  readonly accepted: ScreeningResultV3 | null;
  readonly nextEligibleAtMs: number | null;
  readonly quotaDeferred?: true;
  readonly commandEligibleAtMs?: number | null;
}

export interface ScreeningAttemptIdentityV3 {
  readonly schemaVersion: 3;
  readonly attemptId: string;
  readonly group: ScreeningGroupV3;
}

export interface ScreeningAttemptV3 {
  readonly identity: ScreeningAttemptIdentityV3;
  readonly state: 'reserved' | 'authorized' | 'settled' | 'abandoned';
  readonly logicalCommandId: string;
  readonly charge: ScreeningCharge;
  readonly receipt?: ScreeningPhysicalReceiptV3;
  readonly metering?: ScreeningMeterSettlementV3;
}

export interface ScreeningProofV3 {
  readonly transition: 'registered' | 'reserved' | 'authorized' | 'settled';
  readonly attemptId?: string;
  readonly workKey?: string;
  readonly authorizationUntilMs?: number;
  readonly authorizationUntilUtcMs?: number;
  readonly outcomes?: readonly ScreeningMemberDispositionV3[];
}

export interface ScreeningRegisterV3 extends ScreeningMutationInput {
  readonly schemaVersion: 3;
  readonly identity: ScreeningWorkIdentityV3;
}

export interface ScreeningClaimV3 extends ScreeningMutationInput {
  readonly schemaVersion: 3;
  readonly group: ScreeningGroupV3;
  readonly scopeId: string;
  readonly ledgerGeneration: string;
  readonly charge: ScreeningCharge;
  readonly meterPolicy?: readonly (Omit<ScreeningMeterWindow, 'remaining'> & {
    safetyMargin: number;
  })[];
}

export interface ScreeningAuthorizeV3
  extends ScreeningMutationInput, ScreeningAttemptIdentityV3 {
  readonly deadlineMs?: number;
  readonly expectedCharge?: ScreeningCharge;
}

export interface ScreeningConfirmV3 extends ScreeningAttemptIdentityV3 {
  readonly lease: ScreeningLease;
  readonly scopeId: string;
  readonly ledgerGeneration: string;
  readonly deadlineMs?: number;
  readonly expectedCharge?: ScreeningCharge;
}

export interface ScreeningSettleV3
  extends ScreeningMutationInput, ScreeningAttemptIdentityV3 {
  readonly receipt: ScreeningPhysicalReceiptV3;
  readonly observations: readonly ScreeningParticipantEvidenceV3[];
  readonly publicationAllowed?: () => boolean;
}

export type ScreeningReadCaseV3 = Pick<
  ScreeningWorkIdentityV3,
  'schemaVersion' | 'campaignId' | 'caseId'
> & { readonly forLogicalCommand?: string };

export interface RankingRead {
  readonly schemaVersion: typeof rankingVersion;
  readonly identity: RankingIdentity;
  readonly forLogicalCommand?: string;
}
export type RankingRegister = ScreeningMutationInput &
  Omit<RankingRead, 'forLogicalCommand'> & {
    readonly rankingInputText: string;
  };
export interface RankingBinding {
  readonly schemaVersion: typeof rankingVersion;
  readonly participant: {
    readonly identity: RankingIdentity;
    readonly localId: 'p1';
  };
  readonly request: RankingRequestWitness;
}
export type RankingReserve = ScreeningMutationInput &
  RankingBinding & {
    readonly scopeId: string;
    readonly ledgerGeneration: string;
    readonly charge: ScreeningCharge;
  };
export type RankingAttemptRef = RankingBinding & { readonly attemptId: string };
export type RankingAuthorize = ScreeningMutationInput &
  RankingAttemptRef & {
    readonly deadlineMs?: number;
    readonly expectedCharge: ScreeningCharge;
  };
export type RankingConfirm = RankingAttemptRef & {
  readonly lease: ScreeningLease;
  readonly scopeId: string;
  readonly ledgerGeneration: string;
  readonly deadlineMs?: number;
  readonly expectedCharge: ScreeningCharge;
};
export type RankingSettle = ScreeningMutationInput &
  RankingAttemptRef & {
    readonly receipt: RankingReceipt;
    readonly observation: RankingSettlementObservation | null;
    readonly publicationAllowed?: () => boolean;
  };

export type RankingCaseReadback = RankingWorkRow & {
  readonly attempts: readonly RankingAttempt[];
  readonly eligibleAtMs: number | null;
};

export interface DecisionsRead {
  readonly schemaVersion: typeof rankingDecisionsVersion;
  readonly identity: RankingDecisionsIdentity;
  readonly forLogicalCommand?: string;
  readonly source?: FixtureSourceAuthority;
}
export type DecisionsRegister = ScreeningMutationInput &
  Omit<DecisionsRead, 'forLogicalCommand'> & {
    readonly rankingInputText: string;
    readonly spanMap: RankingDecisionsSpanMap;
  };
export interface DecisionsBinding {
  readonly schemaVersion: typeof rankingDecisionsVersion;
  readonly participant: {
    readonly identity: RankingDecisionsIdentity;
    readonly localId: 'p1';
  };
  readonly request: RankingDecisionsRequest;
  readonly source?: FixtureSourceAuthority;
}
export type DecisionsReserve = ScreeningMutationInput &
  DecisionsBinding &
  Pick<RankingReserve, 'scopeId' | 'ledgerGeneration' | 'charge'> & {
    readonly meterBinding: RankingDecisionsMeterBinding;
  };
export type DecisionsAttemptRef = DecisionsBinding & {
  readonly attemptId: string;
};
export type DecisionsAuthorize = ScreeningMutationInput &
  DecisionsAttemptRef &
  Pick<RankingAuthorize, 'deadlineMs' | 'expectedCharge'>;
export type DecisionsConfirm = DecisionsAttemptRef &
  Pick<
    RankingConfirm,
    'lease' | 'scopeId' | 'ledgerGeneration' | 'deadlineMs' | 'expectedCharge'
  > & {
    readonly meterBinding: RankingDecisionsMeterBinding;
  };
export type DecisionsSettle = ScreeningMutationInput &
  DecisionsAttemptRef & {
    readonly receipt: RankingDecisionsReceipt;
    readonly observation: RankingDecisionsObservation | null;
    readonly publicationAllowed?: () => boolean;
  };
export type DecisionsCaseReadback = Omit<DecisionsWorkRow, 'sentenceSpans'> & {
  readonly spanMap: RankingDecisionsSpanMap;
  readonly attempts: readonly DecisionsAttempt[];
  readonly eligibleAtMs: number | null;
};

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
    readonly schemaVersion?: string;
    readonly meterBinding?: unknown;
  }): Promise<ScreeningMutation>;
  readAllowance(scopeId: string): Promise<ScreeningAllowance | null>;
  registerWork(
    input: DecisionsRegister,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  registerWork(
    input: RankingRegister,
  ): Promise<ScreeningMutation<RankingProof>>;
  registerWork(
    input: ScreeningRegisterV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  registerWork(
    input: HistoricalMutationInput & {
      readonly identity: ScreeningWorkIdentity;
    },
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  readCase(identity: RankingRead): Promise<RankingCaseReadback | null>;
  readCase(identity: DecisionsRead): Promise<DecisionsCaseReadback | null>;
  readCase(identity: ScreeningReadCaseV3): Promise<ScreeningWorkRowV3 | null>;
  readCase(
    identity: Pick<ScreeningWorkIdentity, 'campaignId' | 'caseId'> & {
      readonly schemaVersion?: never;
    },
  ): Promise<ScreeningWorkRow | null>;
  readAttempt(
    identity: ScreeningAttemptIdentityV3,
  ): Promise<ScreeningAttemptV3 | null>;
  claimAndReserve(
    input: DecisionsReserve,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  claimAndReserve(
    input: RankingReserve,
  ): Promise<ScreeningMutation<RankingProof>>;
  claimAndReserve(
    input: ScreeningClaimV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  claimAndReserve(
    input: HistoricalMutationInput & {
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
    input: DecisionsAuthorize,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  markDispatchAuthorized(
    input: RankingAuthorize,
  ): Promise<ScreeningMutation<RankingProof>>;
  markDispatchAuthorized(
    input: ScreeningAuthorizeV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  markDispatchAuthorized(
    input: HistoricalMutationInput & {
      readonly identity: ScreeningWorkIdentity;
      readonly attemptId: string;
      readonly deadlineMs?: number;
    },
  ): Promise<ScreeningMutation<ScreeningAttempt>>;
  confirmDispatch(
    input:
      | ScreeningConfirmV3
      | RankingConfirm
      | DecisionsConfirm
      | {
          readonly schemaVersion?: never;
          readonly lease: ScreeningLease;
          readonly identity: ScreeningWorkIdentity;
          readonly attemptId: string;
          readonly scopeId: string;
          readonly ledgerGeneration: string;
          readonly deadlineMs?: number;
        },
  ): Promise<boolean>;
  settleAttempt(input: RankingSettle): Promise<ScreeningMutation<RankingProof>>;
  settleAttempt(
    input: DecisionsSettle,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  settleAttempt(
    input: ScreeningSettleV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  settleAttempt(
    input: HistoricalMutationInput & {
      readonly identity: ScreeningWorkIdentity;
      readonly attemptId: string;
      readonly settlement: ScreeningSettlement;
      readonly publicationAllowed?: () => boolean;
    },
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  dispose(): Promise<void>;
}
