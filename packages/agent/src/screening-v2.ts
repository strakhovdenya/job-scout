import type {
  Result,
  ScreeningBasisV1,
  ScreeningDecisionV2,
} from '@job-scout/core';
import type {
  ScreeningExecutionV1,
  ScreeningRunOptions,
} from './screening-offline.ts';
import type {
  AdmissionV1,
  ModelVisibleRequestV1,
} from './screening-request.ts';
import type { ScriptStep } from './scripted-screening-model.ts';

interface ModelVisibleRequestV2 extends Omit<
  ModelVisibleRequestV1,
  'model' | 'config'
> {
  model: string;
  config: Omit<ModelVisibleRequestV1['config'], 'labels'> & {
    labels: { adk_agent_name: string };
  };
}

declare const v2RequestBrand: unique symbol;

type AdmittedScreeningRequestV2 = Readonly<{
  [v2RequestBrand]: true;
  admission: Omit<AdmissionV1, 'envelope' | 'instructionVersion'> & {
    instructionVersion: string;
    envelope: ModelVisibleRequestV2;
  };
}>;

export interface ScreeningScriptV2 {
  schemaVersion: 2;
  steps: readonly ScriptStep[];
}

interface ScreeningRunOptionsV2 extends Omit<
  ScreeningRunOptions,
  'request' | 'model'
> {
  request: AdmittedScreeningRequestV2;
  script: ScreeningScriptV2;
}

type AcceptedV1 = Extract<ScreeningExecutionV1, { kind: 'accepted' }>;
type ScreeningExecutionV2 =
  | (Omit<AcceptedV1, 'decision'> & { decision: ScreeningDecisionV2 })
  | Exclude<ScreeningExecutionV1, AcceptedV1>;

export function buildScreeningRequestV2(
  _basis: ScreeningBasisV1,
): Result<AdmittedScreeningRequestV2> {
  throw new Error('A2 Session 1 scaffold');
}

export function runScriptedScreeningV2(
  _options: ScreeningRunOptionsV2,
): Promise<ScreeningExecutionV2> {
  throw new Error('A2 Session 1 scaffold');
}
