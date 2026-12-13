import { createHash } from 'node:crypto';
import { zodObjectToSchema } from '@google/adk';
import { canonicalIngestionJson, hashIngestionJson } from '@job-scout/core';
import { z } from 'zod';
import { rankingInstructionV1 } from './ranking-instruction.ts';
import {
  groqAuthority,
  groqHeaders,
  groqPath,
} from './screening-transport/groq-https.ts';
import type { GroqRequestDescriptor } from './screening-transport/groq-contracts.ts';

export const rankingAgentNameV1 = 'vacancy_ranker_v1';
export const rankingModelV1 = 'openai/gpt-oss-120b';
export const rankingGenerationLimitV1 = 1_200;
// Headroom for the tool-free Harmony roles, delimiters and system metadata.
const harmonyFramingBytes = 512;
export const rankingAdkSchemaV1: ReturnType<typeof zodObjectToSchema> =
  zodObjectToSchema(
    z.object({
      id: z.enum(['p1']),
      score: z.number().int().min(0).max(100),
      reason: z.string(),
    }),
  );

const responseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'screening_v3_diagnostic',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', enum: ['p1'] },
        score: { type: 'integer', minimum: 0, maximum: 100 },
        reason: { type: 'string' },
      },
      required: ['id', 'score', 'reason'],
      additionalProperties: false,
    },
  },
};

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function materializeRankingWireV1(userText: string) {
  const capture = canonicalIngestionJson({
    model: rankingModelV1,
    stream: false,
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    config: {
      labels: { adk_agent_name: rankingAgentNameV1 },
      responseMimeType: 'application/json',
      responseSchema: rankingAdkSchemaV1,
      systemInstruction: rankingInstructionV1,
    },
  });
  const body = JSON.stringify({
    model: rankingModelV1,
    stream: false,
    n: 1,
    temperature: 0.6,
    top_p: 1,
    reasoning_effort: 'low',
    include_reasoning: false,
    max_completion_tokens: rankingGenerationLimitV1,
    messages: [
      { role: 'system', content: rankingInstructionV1 },
      { role: 'user', content: userText },
    ],
    response_format: responseFormat,
  });
  const captureSha256 = digest(capture);
  const captureBytes = Buffer.byteLength(capture, 'utf8');
  const bodySha256 = digest(body);
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  const promptBytes =
    Buffer.byteLength(rankingInstructionV1, 'utf8') +
    Buffer.byteLength(userText, 'utf8') +
    Buffer.byteLength(JSON.stringify(responseFormat), 'utf8');
  // Byte-level BPE can only merge the bytes of this bounded synthetic prompt.
  const inputTokenBound = Math.max(
    bodyBytes,
    promptBytes + harmonyFramingBytes,
  );
  const origin = 'https://' + groqAuthority;
  const request: GroqRequestDescriptor = {
    method: 'POST',
    origin,
    path: groqPath,
    model: rankingModelV1,
    bodySha256,
    bodyBytes,
    identitySha256: hashIngestionJson([
      'ranking-singleton-wire-v1',
      'POST',
      origin,
      groqPath,
      groqHeaders(bodyBytes),
      captureSha256,
      bodySha256,
    ]),
  };
  return {
    capture,
    body,
    request,
    captureSha256,
    captureBytes,
    inputTokenBound,
  };
}

export function reconstructRankingRequestV1(userText: string) {
  const { request, captureSha256, captureBytes } =
    materializeRankingWireV1(userText);
  return {
    captureSha256,
    captureBytes,
    bodySha256: request.bodySha256,
    bodyBytes: request.bodyBytes,
    descriptorSha256: request.identitySha256,
  };
}
