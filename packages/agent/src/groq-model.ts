import type { LlmRequest } from '@google/adk';
import type {
  ModelScreeningResultV2,
  Result,
  ScreeningBasisV1,
  ScreeningCharge,
  ScreeningDecisionV2,
} from '@job-scout/core';

export interface GroqScreeningProfile {
  readonly model: string;
  readonly maxCompletionTokens: number;
  readonly maxInputTokens: number;
}

export interface GroqCapture {
  readonly model: string;
  readonly stream: false;
  readonly contents: LlmRequest['contents'];
  readonly config: LlmRequest['config'];
}

export interface GroqRequestDescriptor {
  readonly method: 'POST';
  readonly origin: string;
  readonly path: string;
  readonly model: string;
  readonly bodySha256: string;
  readonly bodyBytes: number;
}

declare const preparedGroqBrand: unique symbol;

export interface PreparedGroqScreeningAttempt {
  readonly [preparedGroqBrand]: true;
  readonly request: GroqRequestDescriptor;
  readonly expectedCapture: GroqCapture;
  readonly captureSha256: string;
  readonly instructionVersion: string;
  readonly charge: ScreeningCharge;
}

export interface GroqPhysicalStart extends GroqRequestDescriptor {
  readonly address: string;
}

export interface GroqOfflineTransport {
  readonly port: number;
  readonly ca: string;
  readonly resolve: (hostname: string, signal: AbortSignal) => Promise<string>;
  readonly observeStart: (request: GroqPhysicalStart) => void;
}

export interface GroqStartPermit {
  readonly signal: AbortSignal;
  readonly expiresAtMs: number;
  readonly isCurrent: () => boolean;
}

export interface GroqScreeningControls {
  readonly basis: ScreeningBasisV1;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly executionDeadlineMs: number;
  readonly cleanupDeadlineMs: number;
  readonly credential: string;
  readonly offlineTransport?: GroqOfflineTransport;
  readonly authorizeAndStart: (
    start: (permit: GroqStartPermit) => boolean,
  ) => Promise<void>;
}

interface GroqDeliveryEvidence {
  readonly delivery: 'unsent' | 'possible' | 'responded';
  readonly usage: ScreeningCharge | null;
  readonly rawOutcome: ModelScreeningResultV2['outcome'] | null;
  readonly cleanup: 'not_started' | 'closed' | 'uncertain';
  readonly retryAfterMs?: number;
}

export type GroqScreeningResult = GroqDeliveryEvidence &
  (
    | { readonly kind: 'accepted'; readonly decision: ScreeningDecisionV2 }
    | { readonly kind: 'refused' }
    | { readonly kind: 'unresolved'; readonly reason: string }
  );

export function prepareGroqScreeningAttempt(
  _basis: ScreeningBasisV1,
  _profile: GroqScreeningProfile,
): Result<PreparedGroqScreeningAttempt> {
  throw new Error('B1 Session 1 scaffold: prepareGroqScreeningAttempt');
}

export function runGroqScreeningAttempt(
  _prepared: PreparedGroqScreeningAttempt,
  _controls: GroqScreeningControls,
): Promise<GroqScreeningResult> {
  throw new Error('B1 Session 1 scaffold: runGroqScreeningAttempt');
}
