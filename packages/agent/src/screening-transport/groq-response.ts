import { createHash } from 'node:crypto';
import { groqModel, type GroqHttpResponse } from './groq-https.ts';
import {
  safeScreeningText,
  screeningOutcomeSchema,
  type ScreeningCharge,
  type ScreeningMeterEvidenceV3,
  type ScreeningMeterUnit,
  type ScreeningOutcome,
} from '@job-scout/core';
import { z } from 'zod';

const tokenCount = z.int().nonnegative();
const usageSchema = z.object({
  prompt_tokens: z.unknown().optional(),
  completion_tokens: z.unknown().optional(),
  total_tokens: z.unknown().optional(),
  completion_tokens_details: z.unknown().optional(),
});
const completionDetailsSchema = z.object({
  reasoning_tokens: z.unknown().optional(),
});
const accountingKeys = {
  envelope: new Set(['usage']),
  usage: new Set(Object.keys(usageSchema.shape)),
  details: new Set(Object.keys(completionDetailsSchema.shape)),
};
const responseSchema = z.object({
  model: z.string(),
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
  readonly metering?: ScreeningMeterEvidenceV3;
  readonly digest?: string;
  readonly retryAfterMs?: number;
  readonly completionEvidenced?: true;
  readonly generationError?: 'json_validate_failed';
  readonly finishReason?: 'stop' | 'content_filter';
}

export type GroqResponse = Receipt &
  (
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'refused' }
    | { readonly kind: 'unresolved'; readonly reason: string }
  );

function countOf(value: unknown): number | undefined {
  const parsed = tokenCount.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function ambiguousUsageKeys(text: string): ReadonlySet<string> {
  // JSON.parse validates syntax first. Inspect only the three accounting object
  // levels since its parsed value retains just the last occurrence of a key.
  type Scope = keyof typeof accountingKeys;
  const stack: ({ scope: Scope; seen: Set<string> } | null)[] = [];
  const ambiguous = new Set<string>();
  let next: Scope | undefined = 'envelope';
  for (const [token, string, colon] of text.matchAll(
    /("(?:\\[\s\S]|[^"\\])*")([\t\n\r ]*:)?|[{}[\]]/gu,
  )) {
    if (token === '{') {
      stack.push(next ? { scope: next, seen: new Set() } : null);
    } else if (token === '[') {
      stack.push(null);
    } else if (token === '}' || token === ']') {
      stack.pop();
    }
    next = undefined;
    const current = stack.at(-1);
    if (current && string && colon) {
      const key: unknown = JSON.parse(string);
      if (typeof key !== 'string' || !accountingKeys[current.scope].has(key)) {
        continue;
      }
      if (current.seen.has(key)) {
        ambiguous.add(key);
      }
      current.seen.add(key);
      if (key === 'usage') {
        next = 'usage';
      } else if (key === 'completion_tokens_details') {
        next = 'details';
      }
    }
  }
  return ambiguous;
}

function usageFrom(
  value: unknown,
  ambiguous: ReadonlySet<string>,
): Pick<Receipt, 'usage' | 'partialUsage' | 'metering'> {
  const parsed = usageSchema.safeParse(value);
  const exact: Partial<Record<ScreeningMeterUnit, number>> = {};
  const lowerBound: Partial<Record<ScreeningMeterUnit, number>> = {};
  const unrepresentable: ScreeningMeterUnit[] = [];
  if (!parsed.success || ambiguous.has('usage')) {
    return {
      usage: null,
      metering: {
        kind: ambiguous.size ? 'contradictory' : 'absent',
        exact,
        lowerBound,
        unrepresentable,
      },
    };
  }
  const prompt = ambiguous.has('prompt_tokens')
    ? undefined
    : parsed.data.prompt_tokens;
  const completion = ambiguous.has('completion_tokens')
    ? undefined
    : parsed.data.completion_tokens;
  const total = ambiguous.has('total_tokens')
    ? undefined
    : parsed.data.total_tokens;
  const details = ambiguous.has('completion_tokens_details')
    ? undefined
    : parsed.data.completion_tokens_details;
  const inputTokens = countOf(prompt);
  const completionTokens = countOf(completion);
  const combinedTokens = countOf(total);
  const parsedDetails = completionDetailsSchema.safeParse(details);
  const reasoning = ambiguous.has('reasoning_tokens')
    ? undefined
    : parsedDetails.data?.reasoning_tokens;
  const reasoningTokens = countOf(reasoning);
  const overflow = (count: unknown) =>
    typeof count === 'number' &&
    Number.isInteger(count) &&
    count > Number.MAX_SAFE_INTEGER;
  if (overflow(prompt)) {
    unrepresentable.push('inputTokens');
  }
  if (overflow(completion) || overflow(reasoning)) {
    unrepresentable.push('completionTokens');
  }
  const combinedFloor =
    (inputTokens ?? 0) + Math.max(completionTokens ?? 0, reasoningTokens ?? 0);
  const contradictsGeneration =
    completionTokens !== undefined && (reasoningTokens ?? 0) > completionTokens;
  const completeComponents =
    inputTokens !== undefined && completionTokens !== undefined;
  const contradictsTotal =
    combinedTokens !== undefined &&
    (combinedTokens < combinedFloor ||
      (completeComponents && combinedTokens !== combinedFloor));
  const contradictory =
    contradictsGeneration || contradictsTotal || ambiguous.size > 0;
  if (inputTokens !== undefined) {
    exact.inputTokens = inputTokens;
  }
  if (
    completionTokens !== undefined &&
    !contradictsGeneration &&
    !unrepresentable.includes('completionTokens')
  ) {
    exact.completionTokens = completionTokens;
  }
  if (
    !Number.isSafeInteger(combinedFloor) ||
    overflow(total) ||
    unrepresentable.length > 0
  ) {
    unrepresentable.push('combinedTokens');
  }
  if (
    inputTokens === undefined &&
    completionTokens === undefined &&
    combinedTokens === undefined &&
    reasoningTokens === undefined &&
    unrepresentable.length === 0 &&
    !contradictory
  ) {
    return {
      usage: null,
      metering: { kind: 'absent', exact, lowerBound, unrepresentable },
    };
  }
  exact.requests = 1;
  if (contradictory || unrepresentable.length > 0) {
    if (inputTokens !== undefined) {
      lowerBound.inputTokens = inputTokens;
    }
    if (
      !unrepresentable.includes('completionTokens') &&
      (completionTokens !== undefined || reasoningTokens !== undefined)
    ) {
      lowerBound.completionTokens = Math.max(
        completionTokens ?? 0,
        reasoningTokens ?? 0,
      );
    }
    if (
      !unrepresentable.includes('combinedTokens') &&
      (inputTokens !== undefined ||
        completionTokens !== undefined ||
        reasoningTokens !== undefined ||
        combinedTokens !== undefined)
    ) {
      lowerBound.combinedTokens = Math.max(combinedFloor, combinedTokens ?? 0);
    }
    return {
      usage: null,
      metering: {
        kind: contradictory ? 'contradictory' : 'partial',
        exact,
        lowerBound,
        unrepresentable,
      },
    };
  }
  if (completionTokens === undefined && reasoningTokens !== undefined) {
    lowerBound.completionTokens = reasoningTokens;
  }
  if (combinedTokens !== undefined) {
    exact.combinedTokens = combinedTokens;
  } else if (completeComponents) {
    exact.combinedTokens = combinedFloor;
  } else if (
    inputTokens !== undefined ||
    completionTokens !== undefined ||
    reasoningTokens !== undefined
  ) {
    lowerBound.combinedTokens = combinedFloor;
  }
  if (
    inputTokens !== undefined &&
    completionTokens !== undefined &&
    combinedTokens !== undefined
  ) {
    return {
      usage: { requests: 1, inputTokens, completionTokens, combinedTokens },
      metering: { kind: 'reliable', exact, lowerBound, unrepresentable },
    };
  }
  return {
    usage: null,
    partialUsage: exact,
    metering: { kind: 'partial', exact, lowerBound, unrepresentable },
  };
}

const failedGenerationSchema = z.object({
  error: z.object({
    code: z.literal('json_validate_failed'),
    failed_generation: z.string().refine((text) => text.trim().length > 0),
  }),
});

export function readGroqResponse(
  response: GroqHttpResponse,
  model = groqModel,
): GroqResponse {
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
  if ((status !== 200 && status !== 400) || !body) {
    const retryable =
      response.interrupted === true || [500, 502, 503, 504].includes(status);
    return {
      kind: 'unresolved',
      reason: retryable ? 'temporary_status' : 'invalid_completion',
      usage: null,
    };
  }
  const digest = createHash('sha256').update(body).digest('hex');
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    value = JSON.parse(text);
  } catch {
    return {
      kind: 'unresolved',
      reason: 'invalid_completion',
      usage: null,
      digest,
    };
  }
  if (status === 400) {
    if (failedGenerationSchema.safeParse(value).success) {
      return {
        kind: 'unresolved',
        reason: 'invalid_completion',
        usage: null,
        digest,
        completionEvidenced: true,
        generationError: 'json_validate_failed',
      };
    }
    return {
      kind: 'unresolved',
      reason: 'invalid_completion',
      usage: null,
      digest,
    };
  }
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success || parsed.data.model !== model) {
    return {
      kind: 'unresolved',
      reason: 'invalid_completion',
      usage: null,
      digest,
    };
  }
  const metering = usageFrom(parsed.data.usage, ambiguousUsageKeys(text));
  const choice = choiceSchema.safeParse(parsed.data.choices);
  if (choice.success) {
    const {
      message: { content, refusal },
      finish_reason: finishReason,
    } = choice.data[0];
    if ((refusal || finishReason === 'content_filter') && content === null) {
      return { kind: 'refused', ...metering, digest, finishReason };
    }
    if (!refusal && finishReason === 'stop') {
      if (
        content &&
        Buffer.byteLength(content) <= 64 * 1024 &&
        safeScreeningText(content, true)
      ) {
        return {
          kind: 'text',
          text: content,
          ...metering,
          digest,
          finishReason,
          completionEvidenced: true,
        };
      }
      return {
        kind: 'unresolved',
        reason: 'invalid_completion',
        ...metering,
        digest,
        finishReason,
        completionEvidenced: true,
      };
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
