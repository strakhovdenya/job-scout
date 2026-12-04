import { z } from 'zod';
import {
  isFinalResponse,
  zodObjectToSchema,
  type Event,
  type LlmRequest,
} from '@google/adk';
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
export interface ModelVisibleRequest<
  Model extends string,
  Agent extends string,
> {
  model: Model;
  stream: false;
  contents: readonly [{ role: 'user'; parts: readonly [{ text: string }] }];
  config: {
    systemInstruction: string;
    responseMimeType: 'application/json';
    responseSchema: JsonObject;
    labels: { adk_agent_name: Agent };
  };
}
export type ModelVisibleRequestV1 = ModelVisibleRequest<
  typeof screeningModel,
  typeof screeningAgentName
>;

export interface ScreeningAdmission<
  Envelope extends ModelVisibleRequest<string, string>,
  Version extends string,
> {
  basis: ScreeningBasisIdentityV1;
  instructionVersion: Version;
  requestHash: Sha256;
  requestBytes: SafeInt;
  envelope: Envelope;
}
export type AdmissionV1 = ScreeningAdmission<
  ModelVisibleRequestV1,
  typeof screeningInstructionVersion
>;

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
const requestLimit = 48 * 1024;

export function screeningRequestContract<
  const Model extends string,
  const Agent extends string,
  const Version extends string,
>(
  model: Model,
  agentName: Agent,
  instructionVersion: Version,
  instruction: string,
  outputSchema: ReturnType<typeof zodObjectToSchema>,
) {
  const wireSchema = schemaObject.parse(outputSchema);
  const wireSchemaJson = canonicalIngestionJson(wireSchema);
  const requestShape = z.strictObject({
    model: z.literal(model),
    stream: z.literal(false),
    contents: z.tuple([
      z.strictObject({
        role: z.literal('user'),
        parts: z.tuple([
          z.strictObject({ text: z.string().max(requestLimit) }),
        ]),
      }),
    ]),
    config: z.strictObject({
      systemInstruction: z.literal(instruction),
      responseMimeType: z.literal('application/json'),
      responseSchema: schemaObject.refine(
        (value) => canonicalIngestionJson(value) === wireSchemaJson,
      ),
      labels: z.strictObject({ adk_agent_name: z.literal(agentName) }),
    }),
  });
  const schema = z
    .unknown()
    .refine((value) => isScreeningData(value, 32, true))
    .pipe(
      requestShape.refine((value) => {
        return Buffer.byteLength(canonicalIngestionJson(value)) <= requestLimit;
      }),
    );

  function prepare(basis: ScreeningBasisV1): Result<{
    envelope: ModelVisibleRequest<Model, Agent>;
    canonical: string;
    requestBytes: number;
  }> {
    if (!recognizesScreeningBasis(basis)) {
      return {
        kind: 'unresolved',
        problem: { code: 'binding_mismatch', field: 'request' },
      };
    }
    const envelope: ModelVisibleRequest<Model, Agent> = {
      model,
      stream: false,
      contents: [
        {
          role: 'user',
          parts: [{ text: canonicalIngestionJson(basis.input) }],
        },
      ],
      config: {
        systemInstruction: instruction,
        responseMimeType: 'application/json',
        responseSchema: wireSchema,
        labels: { adk_agent_name: agentName },
      },
    };
    const canonical = canonicalIngestionJson(envelope);
    const requestBytes = Buffer.byteLength(canonical);
    if (requestBytes > requestLimit) {
      return {
        kind: 'unresolved',
        problem: { code: 'request_too_large', field: 'request' },
      };
    }
    return { kind: 'ok', value: { envelope, canonical, requestBytes } };
  }

  function admit(
    basis: ScreeningBasisV1,
  ): Result<ScreeningAdmission<ModelVisibleRequest<Model, Agent>, Version>> {
    const prepared = prepare(basis);
    if (prepared.kind !== 'ok') {
      return prepared;
    }
    const { envelope, requestBytes } = prepared.value;
    return {
      kind: 'ok',
      value: {
        basis: basis.identity,
        instructionVersion,
        requestHash: hashIngestionJson(envelope),
        requestBytes,
        envelope,
      },
    };
  }
  return { schema, admit, prepare };
}

const v1Contract = screeningRequestContract(
  screeningModel,
  screeningAgentName,
  screeningInstructionVersion,
  screeningInstruction,
  screeningOutputSchema,
);
export const modelVisibleRequestSchema = v1Contract.schema;
const admitted = new WeakMap<AdmittedScreeningRequestV1, ScreeningBasisV1>();

export function buildScreeningRequest(
  basis: ScreeningBasisV1,
): Result<AdmittedScreeningRequestV1> {
  const result = v1Contract.admit(basis);
  if (result.kind !== 'ok') {
    return result;
  }
  const request = freezeScreeningData({
    admission: result.value,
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

interface CapturedModelRequest {
  model: LlmRequest['model'];
  stream: boolean | undefined;
  contents: LlmRequest['contents'];
  config: LlmRequest['config'];
}

export function capturedRequest(
  request: LlmRequest,
  stream: boolean | undefined,
): CapturedModelRequest | undefined {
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
  return {
    model: request.model,
    stream,
    contents: request.contents,
    config: request.config,
  };
}

export function controlCutoff(signal: AbortSignal) {
  const stopped = Promise.withResolvers<null>();
  const stop = () => {
    stopped.resolve(null);
  };
  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener('abort', stop, { once: true });
  }
  return {
    promise: stopped.promise,
    dispose: () => {
      signal.removeEventListener('abort', stop);
    },
  };
}

export function terminalText(
  event: Event,
  agentName: string,
): string | undefined {
  const { actions, content } = event;
  const allowedActions = [
    'skipSummarization',
    'stateDelta',
    'artifactDelta',
    'transferToAgent',
    'escalate',
    'requestedAuthConfigs',
    'requestedToolConfirmations',
  ];
  if (
    event.author !== agentName ||
    event.partial ||
    event.interrupted ||
    event.errorCode !== undefined ||
    event.errorMessage !== undefined ||
    event.longRunningToolIds?.length ||
    actions.transferToAgent !== undefined ||
    actions.escalate ||
    actions.skipSummarization ||
    Object.keys(actions.stateDelta).length ||
    Object.keys(actions.artifactDelta).length ||
    Object.keys(actions.requestedAuthConfigs).length ||
    Object.keys(actions.requestedToolConfirmations).length ||
    Object.keys(actions).some((key) => !allowedActions.includes(key)) ||
    content?.role !== 'model' ||
    Object.keys(content).some((key) => key !== 'role' && key !== 'parts') ||
    content.parts?.length !== 1
  ) {
    return;
  }
  const [part] = content.parts;
  if (
    typeof part?.text === 'string' &&
    Object.keys(part).length === 1 &&
    Buffer.byteLength(part.text) <= 64 * 1024 &&
    isFinalResponse(event)
  ) {
    return part.text;
  }
  return undefined;
}

export function capturedRequestHash(
  request: LlmRequest,
  stream: boolean | undefined,
  expected: ScreeningAdmission<ModelVisibleRequest<string, string>, string>,
  schema: z.ZodType,
): string | undefined {
  const captured = schema.safeParse(capturedRequest(request, stream));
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
