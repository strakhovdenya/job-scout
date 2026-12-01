import { z } from 'zod';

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

export const screeningScriptSchema = z.custom<ScreeningScriptV1>(() => false);
export const screeningTokenUsageSchema = z.custom<TokenUsage>(() => false);
export function createScriptedScreeningModel(
  _script: unknown,
): Result<ScriptedScreeningModelV1> {
  throw new Error('not_implemented');
}
