import { z } from 'zod';

import type {
  EligibilityClaim,
  LanguageClaim,
  Problem,
  RequirementClaim,
  SafeInt,
  ScreeningBasisV1,
  ScreeningDecisionV1,
  ScreeningOutcome,
  Sha256,
} from '@job-scout/core';
import type { AdmittedScreeningRequestV1 } from './screening-request.ts';
import type {
  ScriptedScreeningModelV1,
  TokenUsage,
} from './scripted-screening-model.ts';

export interface ScreeningTelemetry {
  modelCalls: 0 | 1;
  scriptStarts: 0 | 1;
  capturedRequestHash: Sha256 | null;
  rawOutcome: ScreeningOutcome | null;
  completion: 'none' | 'schema_valid' | 'schema_invalid';
  responseBytes: SafeInt | null;
  rawTechnical: readonly RequirementClaim[] | null;
  rawLanguages: readonly LanguageClaim[] | null;
  rawEligibility: readonly EligibilityClaim[] | null;
  usage: TokenUsage;
  cleanup: 'not_started' | 'closed' | 'failed' | 'timed_out';
}
export type ScreeningExecutionV1 =
  | {
      kind: 'accepted';
      requestHash: Sha256;
      decision: ScreeningDecisionV1;
      telemetry: ScreeningTelemetry;
    }
  | { kind: 'unresolved'; problem: Problem; telemetry: ScreeningTelemetry };
export interface ScreeningRunOptions {
  request: AdmittedScreeningRequestV1;
  basis: ScreeningBasisV1;
  model: ScriptedScreeningModelV1;
  signal: AbortSignal;
  now: () => number;
  executionDeadlineMs: number;
  cleanupDeadlineMs: number;
}

export const screeningTelemetrySchema = z.custom<ScreeningTelemetry>(
  () => false,
);
export const screeningExecutionSchema = z.custom<ScreeningExecutionV1>(
  () => false,
);
export function runScreening(
  _options: ScreeningRunOptions,
): Promise<ScreeningExecutionV1> {
  return Promise.reject(new Error('not_implemented'));
}
export function disableOfflineScreeningSdkLogs(): void {
  throw new Error('not_implemented');
}
