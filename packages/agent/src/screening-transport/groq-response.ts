import { createHash } from 'node:crypto';
import { groqModel, type GroqHttpResponse } from './groq-https.ts';
import {
  safeScreeningText,
  screeningOutcomeSchema,
  type ScreeningCharge,
  type ScreeningOutcome,
} from '@job-scout/core';
import { z } from 'zod';

const tokenCount = z.int().nonnegative();
const usageSchema = z
  .object({
    prompt_tokens: tokenCount,
    completion_tokens: tokenCount,
    total_tokens: tokenCount,
    completion_tokens_details: z
      .object({ reasoning_tokens: tokenCount.optional() })
      .nullish(),
  })
  .partial();
const responseSchema = z.object({
  model: z.literal(groqModel),
  object: z.literal('chat.completion'),
  choices: z.unknown(),
  usage: z.unknown(),
});
const choiceSchema = z.tuple([
  z.strictObject({
    index: z.literal(0),
    finish_reason: z.enum(['stop', 'content_filter']),
    logprobs: z.null().optional(),
    message: z.strictObject({
      role: z.literal('assistant'),
      content: z.string().nullable(),
      refusal: z.string().nullish(),
    }),
  }),
]);
const rawSchema = z.object({ outcome: screeningOutcomeSchema });

interface Receipt {
  readonly usage: ScreeningCharge | null;
  readonly partialUsage?: Partial<ScreeningCharge>;
  readonly digest?: string;
  readonly retryAfterMs?: number;
}

export type GroqResponse = Receipt &
  (
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'refused' }
    | { readonly kind: 'unresolved'; readonly reason: string }
  );

function usageFrom(value: unknown): Pick<Receipt, 'usage' | 'partialUsage'> {
  const parsed = usageSchema.safeParse(value);
  if (!parsed.success) {
    return { usage: null };
  }
  const {
    prompt_tokens: inputTokens,
    completion_tokens: completionTokens,
    total_tokens: combinedTokens,
    completion_tokens_details: details,
  } = parsed.data;
  const known = (inputTokens ?? 0) + (completionTokens ?? 0);
  if (
    (combinedTokens !== undefined && combinedTokens < known) ||
    (completionTokens !== undefined &&
      (details?.reasoning_tokens ?? 0) > completionTokens)
  ) {
    return { usage: null };
  }
  if (
    inputTokens !== undefined &&
    completionTokens !== undefined &&
    combinedTokens !== undefined
  ) {
    return combinedTokens === known
      ? {
          usage: { requests: 1, inputTokens, completionTokens, combinedTokens },
        }
      : { usage: null };
  }
  return {
    usage: null,
    partialUsage: {
      requests: 1,
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(completionTokens === undefined ? {} : { completionTokens }),
      ...(combinedTokens === undefined ? {} : { combinedTokens }),
    },
  };
}

export function readGroqResponse(response: GroqHttpResponse): GroqResponse {
  const { status, body, retryAfter } = response;
  if (status === 429) {
    const delay =
      retryAfter && /^\d{1,9}$/.test(retryAfter)
        ? Number(retryAfter) * 1_000
        : undefined;
    return {
      kind: 'unresolved',
      reason: 'rate_limited',
      usage: null,
      ...(delay === undefined ? {} : { retryAfterMs: delay }),
    };
  }
  if (status !== 200 || !body) {
    const retryable =
      response.interrupted === true || [500, 502, 503, 504].includes(status);
    return {
      kind: 'unresolved',
      reason: retryable ? 'temporary_status' : 'invalid_completion',
      usage: null,
    };
  }
  const digest = createHash('sha256').update(body).digest('hex');
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return {
      kind: 'unresolved',
      reason: 'invalid_completion',
      usage: null,
      digest,
    };
  }
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      reason: 'invalid_completion',
      usage: null,
      digest,
    };
  }
  const metering = usageFrom(parsed.data.usage);
  const choice = choiceSchema.safeParse(parsed.data.choices);
  if (choice.success) {
    const {
      message: { content, refusal },
      finish_reason: finishReason,
    } = choice.data[0];
    if ((refusal || finishReason === 'content_filter') && content === null) {
      return { kind: 'refused', ...metering, digest };
    }
    if (
      !refusal &&
      finishReason === 'stop' &&
      content &&
      Buffer.byteLength(content) <= 64 * 1024 &&
      safeScreeningText(content, true)
    ) {
      return { kind: 'text', text: content, ...metering, digest };
    }
  }
  return {
    kind: 'unresolved',
    reason: 'invalid_completion',
    ...metering,
    digest,
  };
}

export function readGroqCandidate(text: string): {
  readonly value: unknown;
  readonly outcome: ScreeningOutcome | null;
} {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { value: null, outcome: null };
  }
  const raw = rawSchema.safeParse(value);
  return { value, outcome: raw.success ? raw.data.outcome : null };
}
