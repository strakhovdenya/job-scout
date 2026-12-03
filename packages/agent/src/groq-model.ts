import { createHash } from 'node:crypto';
import {
  freezeScreeningData,
  hashIngestionJson,
  modelScreeningWireShapeV2,
  type Result,
  type ScreeningBasisV1,
} from '@job-scout/core';
import { z } from 'zod';
import { runGroqAdk } from './screening-transport/groq-adk.ts';
import {
  groqAuthority,
  groqHeaders,
  groqModel,
  groqPath,
} from './screening-transport/groq-https.ts';
import {
  screeningBindingV2,
  screeningInstructionVersionV2,
} from './screening-v2.ts';

import type {
  GroqCapture,
  GroqScreeningControls,
  GroqScreeningProfile,
  GroqScreeningResult,
  PreparedGroqScreeningAttempt,
} from './screening-transport/groq-contracts.ts';
export type {
  GroqCapture,
  GroqOfflineTransport,
  GroqPhysicalStart,
  GroqRequestDescriptor,
  GroqScreeningControls,
  GroqScreeningProfile,
  GroqScreeningResult,
  GroqStartPermit,
  PreparedGroqScreeningAttempt,
} from './screening-transport/groq-contracts.ts';

const profileSchema = z.strictObject({
  model: z.literal(groqModel),
  maxInputTokens: z.int().positive(),
  maxCompletionTokens: z.int().positive(),
});
const binding = screeningBindingV2(groqModel);
const { $schema: _schemaDialect, ...wireSchema } = z.toJSONSchema(
  modelScreeningWireShapeV2,
  { target: 'draft-7' },
);

interface GroqBinding {
  readonly basis: ScreeningBasisV1;
  readonly body: Buffer;
  readonly canonicalCapture: string;
}

const preparedBindings = new WeakMap<
  PreparedGroqScreeningAttempt,
  GroqBinding
>();

export function prepareGroqScreeningAttempt(
  basis: ScreeningBasisV1,
  profile: GroqScreeningProfile,
): Result<PreparedGroqScreeningAttempt> {
  const parsed = profileSchema.safeParse(profile);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'binding_mismatch', field: 'request' },
    };
  }
  const capture = binding.prepare(basis);
  if (capture.kind !== 'ok') {
    return capture;
  }
  const { envelope, canonical } = capture.value;
  const { maxCompletionTokens, maxInputTokens } = parsed.data;
  const body = Buffer.from(
    JSON.stringify({
      model: groqModel,
      stream: false,
      n: 1,
      temperature: 0.6,
      top_p: 1,
      reasoning_effort: 'low',
      include_reasoning: false,
      max_completion_tokens: maxCompletionTokens,
      messages: [
        { role: 'system', content: binding.instruction },
        { role: 'user', content: envelope.contents[0].parts[0].text },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'screening_v2', strict: true, schema: wireSchema },
      },
    }),
  );
  const combinedTokens = maxInputTokens + maxCompletionTokens;
  if (
    body.length > 64 * 1024 ||
    body.length > maxInputTokens ||
    !Number.isSafeInteger(combinedTokens)
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_too_large', field: 'request' },
    };
  }
  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const captureSha256 = createHash('sha256').update(canonical).digest('hex');
  const origin = 'https://' + groqAuthority;
  const identitySha256 = hashIngestionJson([
    'groq-screening-wire-v1',
    screeningInstructionVersionV2,
    'POST',
    origin,
    groqPath,
    groqModel,
    groqHeaders(body.length),
    bodySha256,
    captureSha256,
  ]);
  const prepared = freezeScreeningData({
    request: {
      method: 'POST',
      origin,
      path: groqPath,
      model: groqModel,
      bodySha256,
      bodyBytes: body.length,
      identitySha256,
    },
    expectedCapture: JSON.parse(canonical) as GroqCapture,
    captureSha256,
    instructionVersion: screeningInstructionVersionV2,
    charge: {
      requests: 1,
      inputTokens: maxInputTokens,
      completionTokens: maxCompletionTokens,
      combinedTokens,
    },
  }) as PreparedGroqScreeningAttempt;
  preparedBindings.set(prepared, { basis, body, canonicalCapture: canonical });
  return { kind: 'ok', value: prepared };
}

export async function runGroqScreeningAttempt(
  prepared: PreparedGroqScreeningAttempt,
  controls: GroqScreeningControls,
): Promise<GroqScreeningResult> {
  const state = preparedBindings.get(prepared);
  if (state?.basis !== controls.basis) {
    return {
      kind: 'unresolved',
      reason: 'binding_mismatch',
      delivery: 'unsent',
      usage: null,
      rawOutcome: null,
      cleanup: 'not_started',
    };
  }
  preparedBindings.delete(prepared);
  return runGroqAdk(prepared, state, binding, { ...controls });
}
