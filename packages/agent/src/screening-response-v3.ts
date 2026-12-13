import {
  freezeScreeningData,
  screeningOutcomeSchema,
  validateScreeningDecisionV3,
} from '@job-scout/core';
import { z } from 'zod';
import { screeningBindingV3 } from './screening-request-v3.ts';
import type {
  DecodedScreeningResponseV3,
  ScreeningObservationV3,
  ScreeningRequestV3,
} from './screening-contracts-v3.ts';

export const modelTextLimitV3 = 64 * 1024;
const rootSchema = z.strictObject({ results: z.array(z.unknown()).max(2) });
const attributionSchema = z.object({ id: z.string(), outcome: z.unknown() });

export function hasUnsafeKeys(text: string): boolean {
  // Tokenize only strings and delimiters. JSON.parse still owns syntax validation.
  const scopes: (Set<string> | null)[] = [];
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]:,]/gu)) {
    const [value] = token;
    if (value === '{' || value === '[') {
      scopes.push(value === '{' ? new Set() : null);
    } else if (value === '}' || value === ']') {
      scopes.pop();
    } else if (value.startsWith('"')) {
      const keys = scopes.at(-1);
      const end = token.index + value.length;
      if (keys && /^[\t\n\r ]*:/u.test(text.slice(end))) {
        const key: unknown = JSON.parse(value);
        if (typeof key !== 'string' || keys.has(key)) {
          return true;
        }
        keys.add(key);
      }
    }
  }
  return false;
}

export function absentObservationV3(id: string): ScreeningObservationV3 {
  return {
    id,
    present: false,
    structuralValid: false,
    rawOutcome: null,
    validation: null,
    factualEvidence: [],
  };
}

export function decodeScreeningResponseV3(
  request: ScreeningRequestV3,
  text: string,
): DecodedScreeningResponseV3 {
  const binding = screeningBindingV3(request);
  const expected = binding?.context.vacancies.map(({ id }) => id) ?? [];
  const unsafe = (): DecodedScreeningResponseV3 =>
    freezeScreeningData({
      envelope: 'unsafe',
      observations: expected.map(absentObservationV3),
    });
  if (
    !binding ||
    typeof text !== 'string' ||
    Buffer.byteLength(text, 'utf8') > modelTextLimitV3
  ) {
    return unsafe();
  }
  let json: unknown;
  try {
    if (hasUnsafeKeys(text)) {
      return unsafe();
    }
    json = JSON.parse(text);
  } catch {
    return unsafe();
  }
  const parsed = rootSchema.safeParse(json);
  if (!parsed.success) {
    return unsafe();
  }

  const observations = new Map<string, ScreeningObservationV3>();
  for (const member of parsed.data.results) {
    const attribution = attributionSchema.safeParse(member);
    if (!attribution.success) {
      return unsafe();
    }
    const { id, outcome } = attribution.data;
    if (!expected.includes(id) || observations.has(id)) {
      return unsafe();
    }
    const validation = validateScreeningDecisionV3(binding.context, member);
    const raw = screeningOutcomeSchema.safeParse(outcome);
    observations.set(id, {
      id,
      present: true,
      structuralValid: validation.structuralValid,
      rawOutcome: raw.success ? raw.data : null,
      validation,
      factualEvidence: validation.factualEvidence,
    });
  }
  return freezeScreeningData({
    envelope: 'attributable',
    observations: expected.map(
      (id) => observations.get(id) ?? absentObservationV3(id),
    ),
  });
}
