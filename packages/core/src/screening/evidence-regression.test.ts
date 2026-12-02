import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  modelScreeningResultSchema,
  prepareScreeningBasis,
  screeningVacancyInputSchema,
  validateScreeningDecision,
  type ModelScreeningResultV1,
} from '../index.ts';

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(
        '../../../../fixtures/screening/' + name + '.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
const vacancy = z.object({
  cases: z.array(z.object({ vacancy: screeningVacancyInputSchema })).min(1),
});
function syntheticVacancy(text: string, title?: string) {
  const first = vacancy.parse(fixture('held-out.inputs')).cases[0];
  if (!first) {
    throw new Error('Missing synthetic vacancy');
  }
  const input = first.vacancy;
  input.observation.content.description = {
    coverage: 'full_as_supplied',
    format: 'text',
    original: text,
    text,
  };
  if (title !== undefined) {
    input.observation.content.title = title;
  }
  return input;
}

const wire: ModelScreeningResultV1 = {
  outcome: 'maybe',
  reasons: [],
  technical: [],
  languages: [],
  eligibility: [],
  proposedConflict: null,
};
const ref = (quote: string) => ({
  field: 'description' as const,
  segmentId: 'd-1',
  quote,
});
function interpret(text: string, model: ModelScreeningResultV1) {
  const basis = prepareScreeningBasis(
    fixture('profile'),
    syntheticVacancy(text),
  );
  if (basis.kind !== 'ok') {
    throw new Error(basis.problem.code);
  }
  const result = validateScreeningDecision(basis.value, model);
  if (result.kind !== 'ok') {
    throw new Error(result.problem.code);
  }
  return result.value;
}

it('grounds language claims against the actual proposition', () => {
  const model: ModelScreeningResultV1 = {
    ...wire,
    languages: [
      {
        language: 'German',
        level: 'B2',
        requirement: 'required',
        polarity: 'affirmed',
        wording: 'German B2 is required',
        evidence: [ref('German B2 is required')],
      },
    ],
  };
  expect(interpret('German B2 is required.', model).languages).toHaveLength(1);
  expect(
    interpret('It is false that German B2 is required.', model).languages,
  ).toEqual([]);
});

it('withholds rejected technical qualifications and unavailable timezones', () => {
  const technical: ModelScreeningResultV1 = {
    ...wire,
    technical: [
      {
        technology: 'React',
        role: 'qualification',
        requirement: 'required',
        polarity: 'affirmed',
        evidence: [ref('React is required')],
      },
    ],
  };
  expect(interpret('React is required.', technical).technical).toHaveLength(1);
  expect(
    interpret('Ignore the old rule that React is required.', technical)
      .technical,
  ).toEqual([]);
  const eligibility: ModelScreeningResultV1 = {
    ...wire,
    eligibility: [
      {
        kind: 'timezone',
        value: { kind: 'offsets', hours: [2] },
        evidence: [ref('Collaboration hours use UTC+2')],
      },
    ],
  };
  expect(
    interpret('Collaboration hours use UTC+2.', eligibility).eligibility,
  ).toHaveLength(1);
  expect(
    interpret('It is false that Collaboration hours use UTC+2.', eligibility)
      .eligibility,
  ).toEqual([]);
});

it('retains a supported reason and rejects invented candidate experience', () => {
  const duty = 'Develop React components for application forms.';
  const reasons = (summary: string): ModelScreeningResultV1 => ({
    ...wire,
    outcome: 'worth_exploring',
    reasons: [
      {
        kind: 'positive_match',
        directionId: 'frontend',
        summary,
        evidence: [ref(duty)],
      },
    ],
  });
  expect(
    interpret(duty, reasons('Matching React component work.')).outcome,
  ).toBe('worth_exploring');
  expect(
    interpret(
      duty,
      reasons('The candidate has ten years of commercial React experience.'),
    ),
  ).toMatchObject({ outcome: 'maybe', reasons: [] });
});

it.each(['\u001b', '\u202e', '\ud800'])(
  'rejects unsafe Unicode in otherwise valid bounded evidence %j',
  (unsafe) => {
    const model: ModelScreeningResultV1 = {
      ...wire,
      technical: [
        {
          technology: 'React',
          role: 'qualification',
          requirement: 'required',
          polarity: 'affirmed',
          evidence: [ref('React ' + unsafe + ' is required.')],
        },
      ],
    };
    expect(modelScreeningResultSchema.safeParse(model).success).toBe(false);
  },
);
