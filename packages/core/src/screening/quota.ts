export interface ScreeningCharge {
  readonly requests: number;
  readonly inputTokens: number;
  readonly completionTokens: number;
  readonly combinedTokens: number;
}

export type ScreeningMeterUnit = keyof ScreeningCharge;

export interface ScreeningMeterWindow {
  readonly id: string;
  readonly unit: ScreeningMeterUnit;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly remaining: number;
}

export interface ScreeningAllowance {
  readonly scopeId: string;
  readonly generation: string;
  readonly meters: readonly ScreeningMeterWindow[];
  readonly nextEligibleAtMs: number;
}
