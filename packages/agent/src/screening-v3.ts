import type {
  Result,
  ScreeningContextV3,
  ScreeningFactEvidenceV3,
  ScreeningOutcome,
  ScreeningValidationV3,
} from '@job-scout/core';
import type { GroqScreeningProfile } from './groq-model.ts';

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

export function buildScreeningRequestV3(
  context: ScreeningContextV3,
  profile: GroqScreeningProfile,
): Result<ScreeningRequestV3>;
export function buildScreeningRequestV3(): never {
  throw new Error('V3 request preparation is unimplemented');
}

export function decodeScreeningResponseV3(
  request: ScreeningRequestV3,
  text: string,
): DecodedScreeningResponseV3;
export function decodeScreeningResponseV3(): never {
  throw new Error('V3 response decoding is unimplemented');
}

export function runScreeningV3Offline(
  controls: ScreeningControlsV3,
): Promise<OfflineScreeningRunV3>;
export function runScreeningV3Offline(): never {
  throw new Error('V3 offline ADK execution is unimplemented');
}
