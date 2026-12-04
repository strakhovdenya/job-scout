import type {
  ScreeningFactEvidenceV3,
  ScreeningOutcome,
  ScreeningValidationV3,
} from '@job-scout/core';

declare const requestBrand: unique symbol;
export interface ScreeningRequestV3 {
  readonly [requestBrand]: true;
  readonly instructionVersion: string;
  readonly captureHash: string;
  readonly captureBytes: number;
  readonly bodyHash: string;
  readonly bodyBytes: number;
  readonly requestHash: string;
}

export interface ScreeningObservationV3 {
  readonly id: string;
  readonly present: boolean;
  readonly structuralValid: boolean;
  readonly rawOutcome: ScreeningOutcome | null;
  readonly validation: ScreeningValidationV3 | null;
  readonly factualEvidence: readonly ScreeningFactEvidenceV3[];
}

export interface DecodedScreeningResponseV3 {
  readonly envelope: 'attributable' | 'unsafe';
  readonly observations: readonly ScreeningObservationV3[];
}

interface ResponderRequest {
  readonly canonicalCapture: string;
  readonly strictBody: string;
  readonly signal: AbortSignal;
}

export type ScreeningReplyV3 =
  | { readonly kind: 'completion'; readonly parts: readonly unknown[] }
  | { readonly kind: 'refused' | 'no_completion' };

export interface ScreeningControlsV3 {
  readonly request: ScreeningRequestV3;
  readonly invoke: (input: ResponderRequest) => Promise<ScreeningReplyV3>;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly cleanupDeadlineMs: number;
  readonly now: () => number;
}

export interface OfflineScreeningRunV3 {
  readonly disposition:
    | 'completed'
    | 'refused'
    | 'no_completion'
    | 'invalid_completion'
    | 'responder_failed'
    | 'capture_mismatch'
    | 'cancelled'
    | 'timeout'
    | 'cleanup_failed'
    | 'cleanup_unconfirmed';
  readonly completion: 'evidenced' | 'unproven';
  readonly cleanup: 'closed' | 'failed' | 'unconfirmed' | 'not_started';
  readonly requestHash: string;
  readonly captureHash: string | null;
  readonly decoded: DecodedScreeningResponseV3 | null;
}
