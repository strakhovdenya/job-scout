import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  type Result,
} from '@job-scout/core';
import {
  buildScreeningRequest,
  createScriptedScreeningModel,
  runScreening,
} from './index.ts';

function unwrap<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error(result.problem.code);
  }
  return result.value;
}

it.each([
  [
    '{"outcome":"skip","reasons":[{"kind":"uncertainty","directionId":null,"summary":"Bad\\u001bvalue","evidence":[{"field":"description","segmentId":"d-1","quote":"Develop React components."}]}],"technical":[],"languages":[],"eligibility":[],"proposedConflict":null}',
    'skip',
  ],
  [
    '{"outcome":"hidden","reasons":[],"technical":[],"languages":[],"eligibility":[],"proposedConflict":null}',
    null,
  ],
] as const)(
  'records only the supported enum from an invalid first wire value',
  async (text, rawOutcome) => {
    const fixture = (name: string): unknown =>
      JSON.parse(
        readFileSync(
          new URL(
            '../../../fixtures/screening/' + name + '.json',
            import.meta.url,
          ),
          'utf8',
        ),
      );
    const [first] = z
      .object({
        cases: z.array(z.object({ vacancy: screeningVacancyInputSchema })),
      })
      .parse(fixture('held-out.inputs')).cases;
    if (!first) {
      throw new Error('Missing fixture');
    }
    const basis = unwrap(
      prepareScreeningBasis(fixture('profile'), first.vacancy),
    );
    const result = await runScreening({
      basis,
      request: unwrap(buildScreeningRequest(basis)),
      model: unwrap(
        createScriptedScreeningModel({
          schemaVersion: 1,
          steps: [{ kind: 'text', delayMs: 0, text, usage: null }],
        }),
      ),
      signal: new AbortController().signal,
      now: () => 0,
      executionDeadlineMs: 2000,
      cleanupDeadlineMs: 2250,
    });
    expect(result).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'schema_violation' },
      telemetry: {
        rawOutcome,
        completion: 'schema_invalid',
        rawTechnical: null,
        scriptStarts: 1,
        modelCalls: 1,
      },
    });
    expect(JSON.stringify(result)).not.toContain('Bad');
  },
);
