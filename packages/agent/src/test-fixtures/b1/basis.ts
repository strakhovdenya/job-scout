import { readFileSync } from 'node:fs';
import {
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  type ModelScreeningResultV2,
  type Result,
  type ScreeningBasisV1,
} from '@job-scout/core';
import { z } from 'zod';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

export function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Rejected test input: ' + result.problem.code);
  }
  return result.value;
}

export function groqBasis(index = 0): ScreeningBasisV1 {
  const inputs = z
    .object({
      cases: z.array(z.object({ vacancy: screeningVacancyInputSchema })),
    })
    .parse(fixture('held-out.inputs.json'));
  const entry = inputs.cases[index];
  if (!entry) {
    throw new Error('Missing frozen test case');
  }
  return accepted(
    prepareScreeningBasis(fixture('profile.json'), entry.vacancy),
  );
}

export const groqProfile = {
  model: 'openai/gpt-oss-20b',
  maxCompletionTokens: 192,
  maxInputTokens: 12_288,
} as const;

export const groundedWire: ModelScreeningResultV2 = {
  outcome: 'maybe',
  reasons: [
    {
      kind: 'uncertainty',
      directionId: null,
      summary: 'The vacancy leaves the exact scope of these duties open.',
      evidence: [
        {
          field: 'description',
          segmentId: 'd-1',
          quote: 'Build web interfaces with TypeScript and React.',
        },
      ],
    },
  ],
  technical: [],
  languages: [],
  eligibility: [],
};
