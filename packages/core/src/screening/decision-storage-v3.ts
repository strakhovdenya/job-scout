import type { ScreeningOutcome } from '../screening.ts';
import type {
  ScreeningDecisionV3,
  ScreeningFactEvidenceV3,
  ScreeningValidationV3,
} from './decision-contracts-v3.ts';
import type { ScreeningCharge, ScreeningMeterUnit } from './quota.ts';

export interface ScreeningMeterEvidenceV3 {
  readonly kind: 'reliable' | 'partial' | 'contradictory' | 'absent';
  readonly exact: Readonly<Partial<ScreeningCharge>>;
  readonly lowerBound: Readonly<Partial<ScreeningCharge>>;
  readonly unrepresentable: readonly ScreeningMeterUnit[];
}

export interface ScreeningMeterSettlementV3 extends ScreeningMeterEvidenceV3 {
  readonly reservation: ScreeningCharge;
  readonly effectiveDebit: Readonly<Partial<ScreeningCharge>>;
  readonly uncertainLiability: Readonly<Partial<ScreeningCharge>>;
}

export interface ScreeningParticipantEvidenceV3 {
  readonly id: string;
  readonly present: boolean;
  readonly structuralValid: boolean;
  readonly rawOutcome: ScreeningOutcome | null;
  readonly factualEvidence: readonly ScreeningFactEvidenceV3[];
  readonly validation: ScreeningValidationV3 | null;
}

export interface ScreeningResultV3 {
  readonly schemaVersion: 3;
  readonly attemptId: string;
  readonly position: number;
  readonly decision: ScreeningDecisionV3;
}

export interface ScreeningPhysicalReceiptV3 {
  readonly schemaVersion: 3;
  readonly delivery: 'unsent' | 'possible' | 'responded';
  readonly observedStart: boolean;
  readonly completion: 'evidenced' | 'unproven';
  readonly envelope: 'attributable' | 'unsafe' | null;
  readonly disposition:
    | 'completed'
    | 'generation_failed'
    | 'unproven_completion'
    | 'cleanup_failed'
    | 'refused'
    | 'timeout'
    | 'transport_failure'
    | 'unsent';
  readonly metering: ScreeningMeterEvidenceV3;
  readonly receiptDigest?: string;
  readonly status?: number;
  readonly code?: 'json_validate_failed';
}
