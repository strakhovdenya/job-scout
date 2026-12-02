import { z } from 'zod';
import { zodObjectToSchema, type LlmRequest } from '@google/adk';
import {
  canonicalIngestionJson,
  freezeScreeningData,
  hashIngestionJson,
  isScreeningData,
  modelScreeningWireShape,
  recognizesScreeningBasis,
} from '@job-scout/core';
import { screeningInstruction } from './screening-instruction.ts';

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

export const screeningModel = 'jobscout-scripted-v1';
export const screeningAgentName = 'vacancy_screener_v1';
export const screeningInstructionVersion = 'early-m3-screening-v1';
export const screeningOutputSchema: ReturnType<typeof zodObjectToSchema> =
  structuredClone(zodObjectToSchema(modelScreeningWireShape));
const schemaObject = z.record(z.string(), z.json());
const wireSchema = schemaObject.parse(screeningOutputSchema);
const wireSchemaJson = canonicalIngestionJson(wireSchema);
const requestLimit = 48 * 1024;

const requestShape = z.strictObject({
  model: z.literal(screeningModel),
  stream: z.literal(false),
  contents: z.tuple([
    z.strictObject({
      role: z.literal('user'),
      parts: z.tuple([z.strictObject({ text: z.string().max(requestLimit) })]),
    }),
  ]),
  config: z.strictObject({
    systemInstruction: z.literal(screeningInstruction),
    responseMimeType: z.literal('application/json'),
    responseSchema: schemaObject.refine(
      (value) => canonicalIngestionJson(value) === wireSchemaJson,
    ),
    labels: z.strictObject({ adk_agent_name: z.literal(screeningAgentName) }),
  }),
});
export const modelVisibleRequestSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 32, true))
  .pipe(
    requestShape.refine((value) => {
      return Buffer.byteLength(canonicalIngestionJson(value)) <= requestLimit;
    }),
  );
const admitted = new WeakMap<AdmittedScreeningRequestV1, ScreeningBasisV1>();

export function buildScreeningRequest(
  basis: ScreeningBasisV1,
): Result<AdmittedScreeningRequestV1> {
  if (!recognizesScreeningBasis(basis)) {
    return {
      kind: 'unresolved',
      problem: { code: 'binding_mismatch', field: 'request' },
    };
  }
  const envelope: ModelVisibleRequestV1 = {
    model: screeningModel,
    stream: false,
    contents: [
      { role: 'user', parts: [{ text: canonicalIngestionJson(basis.input) }] },
    ],
    config: {
      systemInstruction: screeningInstruction,
      responseMimeType: 'application/json',
      responseSchema: wireSchema,
      labels: { adk_agent_name: screeningAgentName },
    },
  };
  const requestBytes = Buffer.byteLength(canonicalIngestionJson(envelope));
  if (requestBytes > requestLimit) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_too_large', field: 'request' },
    };
  }
  const request = freezeScreeningData({
    admission: {
      basis: basis.identity,
      instructionVersion: screeningInstructionVersion,
      requestHash: hashIngestionJson(envelope),
      requestBytes,
      envelope,
    },
  }) as AdmittedScreeningRequestV1;
  admitted.set(request, basis);
  return { kind: 'ok', value: request };
}

export function pairedRequest(
  request: AdmittedScreeningRequestV1,
  basis: ScreeningBasisV1,
): boolean {
  return admitted.get(request) === basis && recognizesScreeningBasis(basis);
}

export function capturedRequestHash(
  request: LlmRequest,
  stream: boolean | undefined,
  expected: AdmissionV1,
): string | undefined {
  const requestKeys = new Set([
    'model',
    'contents',
    'config',
    'liveConnectConfig',
    'toolsDict',
    'allowedTools',
    'previousInteractionId',
  ]);
  if (
    Reflect.ownKeys(request).some(
      (key) => typeof key !== 'string' || !requestKeys.has(key),
    ) ||
    Reflect.ownKeys(request.toolsDict).length !== 0 ||
    (request.allowedTools !== undefined &&
      (!Array.isArray(request.allowedTools) ||
        request.allowedTools.length !== 0)) ||
    request.previousInteractionId !== undefined ||
    Object.values(request.liveConnectConfig).some(
      (value) => value !== undefined,
    )
  ) {
    return undefined;
  }
  const captured = modelVisibleRequestSchema.safeParse({
    model: request.model,
    stream,
    contents: request.contents,
    config: request.config,
  });
  if (!captured.success) {
    return undefined;
  }
  const bytes = canonicalIngestionJson(captured.data);
  if (
    Buffer.byteLength(bytes) !== expected.requestBytes ||
    bytes !== canonicalIngestionJson(expected.envelope)
  ) {
    return undefined;
  }
  return hashIngestionJson(captured.data);
}
