import { z } from 'zod';
import {
  isScreeningData,
  safeScreeningText,
  screeningId,
  screeningInt,
  screeningText,
} from '@job-scout/core';

import type { Id, Result, SafeInt, Text } from '@job-scout/core';

export interface TokenUsage {
  input: SafeInt | null;
  generation: SafeInt | null;
  reasoning: SafeInt | null;
}
export type ScriptStep =
  | { kind: 'text'; delayMs: SafeInt; text: string; usage: TokenUsage | null }
  | { kind: 'refusal'; delayMs: SafeInt }
  | { kind: 'tool_call'; delayMs: SafeInt; name: Id }
  | { kind: 'failure'; delayMs: SafeInt; detail: Text };
export interface ScreeningScriptV1 {
  schemaVersion: 1;
  steps: readonly ScriptStep[];
}
declare const scriptedModelBrand: unique symbol;
export type ScriptedScreeningModelV1 = Readonly<{ [scriptedModelBrand]: true }>;

const count = screeningInt.max(1_000_000).nullable();
export const screeningTokenUsageSchema = z.strictObject({
  input: count,
  generation: count,
  reasoning: count,
});
const delayMs = screeningInt.max(2000);
const scriptShape = z.strictObject({
  schemaVersion: z.literal(1),
  steps: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('text'),
          delayMs,
          text: z
            .string()
            .max(65_537)
            .refine(
              (text) =>
                safeScreeningText(text, true) &&
                Buffer.byteLength(text) <= 65_537,
            ),
          usage: screeningTokenUsageSchema.nullable(),
        }),
        z.strictObject({ kind: z.literal('refusal'), delayMs }),
        z.strictObject({
          kind: z.literal('tool_call'),
          delayMs,
          name: screeningId,
        }),
        z.strictObject({
          kind: z.literal('failure'),
          delayMs,
          detail: screeningText,
        }),
      ]),
    )
    .max(2),
});
export const screeningScriptSchema = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true))
  .pipe(scriptShape);

const scripts = new WeakMap<ScriptedScreeningModelV1, ScreeningScriptV1>();

export function createScriptedScreeningModel(
  script: unknown,
): Result<ScriptedScreeningModelV1> {
  const parsed = screeningScriptSchema.safeParse(script);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_script', field: 'response' },
    };
  }
  const handle = Object.freeze({}) as ScriptedScreeningModelV1;
  scripts.set(handle, parsed.data);
  return { kind: 'ok', value: handle };
}

export function consumeScreeningScript(
  handle: ScriptedScreeningModelV1,
): ScreeningScriptV1 | undefined {
  const script = scripts.get(handle);
  scripts.delete(handle);
  return script;
}
