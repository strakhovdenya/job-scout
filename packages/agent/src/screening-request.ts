import { z } from 'zod';

import type {
  Result,
  SafeInt,
  ScreeningBasisIdentityV1,
  ScreeningBasisV1,
  Sha256,
} from '@job-scout/core';

type JsonValue =
  null | boolean | number | string | JsonObject | readonly JsonValue[];
interface JsonObject {
  readonly [key: string]: JsonValue;
}
export interface ModelVisibleRequestV1 {
  model: 'jobscout-scripted-v1';
  stream: false;
  contents: readonly [{ role: 'user'; parts: readonly [{ text: string }] }];
  config: {
    systemInstruction: string;
    responseMimeType: 'application/json';
    responseSchema: JsonObject;
    labels: { adk_agent_name: 'vacancy_screener_v1' };
  };
}
export interface AdmissionV1 {
  basis: ScreeningBasisIdentityV1;
  instructionVersion: 'early-m3-screening-v1';
  requestHash: Sha256;
  requestBytes: SafeInt;
  envelope: ModelVisibleRequestV1;
}

declare const admittedRequestBrand: unique symbol;
export type AdmittedScreeningRequestV1 = Readonly<{
  [admittedRequestBrand]: true;
  admission: AdmissionV1;
}>;
export const modelVisibleRequestSchema = z.custom<ModelVisibleRequestV1>(
  () => false,
);
export function buildScreeningRequest(
  _basis: ScreeningBasisV1,
): Result<AdmittedScreeningRequestV1> {
  throw new Error('not_implemented');
}
