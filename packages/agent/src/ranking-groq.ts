import type {
  RankingInputV1,
  RankingObservationV1,
  Result,
  ScreeningCharge,
  ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type {
  GroqRequestDescriptor,
  GroqScreeningControls,
  GroqScreeningProfile,
} from './screening-transport/groq-contracts.ts';

declare const preparedRanking: unique symbol;

export interface PreparedGroqRankingAttemptV1 {
  readonly [preparedRanking]: true;
  readonly request: GroqRequestDescriptor;
  readonly captureSha256: string;
  readonly captureBytes: number;
  readonly charge: ScreeningCharge;
}

export interface GroqRankingControlsV1 extends Omit<
  GroqScreeningControls,
  'basis'
> {
  readonly observeCapture?: (capture: unknown) => void;
}

export interface GroqRankingAttemptV1 {
  readonly receipt: Omit<ScreeningPhysicalReceiptV3, 'schemaVersion'>;
  readonly observation: RankingObservationV1 | null;
}

export function prepareGroqRankingAttemptV1(
  _input: RankingInputV1,
  _profile: GroqScreeningProfile,
): Result<PreparedGroqRankingAttemptV1> {
  throw new Error('Ranking request contract is not implemented');
}

export function runGroqRankingAttemptV1(
  _request: PreparedGroqRankingAttemptV1,
  _controls: GroqRankingControlsV1,
): Promise<GroqRankingAttemptV1> {
  return Promise.reject(
    new Error('Ranking attempt contract is not implemented'),
  );
}

export function decodeRankingResponseV1(
  _body: Uint8Array,
): RankingObservationV1 {
  throw new Error('Ranking response contract is not implemented');
}
