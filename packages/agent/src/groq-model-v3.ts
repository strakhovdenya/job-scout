import type {
  Result,
  ScreeningCharge,
  ScreeningContextV3,
  ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type {
  GroqRequestDescriptor,
  GroqScreeningControls,
  GroqScreeningProfile,
} from './screening-transport/groq-contracts.ts';
import type {
  ScreeningObservationV3,
  ScreeningRequestV3,
} from './screening-contracts-v3.ts';

declare const preparedGroqV3Brand: unique symbol;

export interface PreparedGroqScreeningAttemptV3 {
  readonly [preparedGroqV3Brand]: true;
  readonly request: GroqRequestDescriptor;
  readonly capture: ScreeningRequestV3;
  readonly charge: ScreeningCharge;
}

export type GroqScreeningControlsV3 = Omit<GroqScreeningControls, 'basis'>;

export interface GroqScreeningResultV3 {
  readonly receipt: ScreeningPhysicalReceiptV3;
  readonly observations: readonly ScreeningObservationV3[];
}

export function prepareGroqScreeningAttemptV3(
  _context: ScreeningContextV3,
  _profile: GroqScreeningProfile,
): Result<PreparedGroqScreeningAttemptV3> {
  throw new Error(
    'V3-B: exact Groq preparation for the admitted group is missing',
  );
}

export function runGroqScreeningAttemptV3(
  _prepared: PreparedGroqScreeningAttemptV3,
  _controls: GroqScreeningControlsV3,
): Promise<GroqScreeningResultV3> {
  throw new Error(
    'V3-B: the authorized group POST and physical receipt are missing',
  );
}
