import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  prepareScreeningBasis,
  preScreenVacancy,
  screeningVacancyInputSchema,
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

function triage(text: string, title = 'Vacancy') {
  const basis = prepareScreeningBasis(
    fixture('profile'),
    syntheticVacancy(text, title),
  );
  if (basis.kind !== 'ok') {
    throw new Error(basis.problem.code);
  }
  const result = preScreenVacancy(basis.value);
  if (result.kind !== 'ok') {
    throw new Error(result.problem.code);
  }
  return result.value.kind;
}

it('requires a current exclusive restriction and considers conflicting title wording', () => {
  const rule =
    'This role is onsite only. Remote and hybrid arrangements are unavailable.';
  expect(triage(rule)).toBe('hard_conflict');
  expect(triage('The statement “' + rule + '” is false.')).not.toBe(
    'hard_conflict',
  );
  expect(triage(rule + '\n\nThat statement does not apply.')).not.toBe(
    'hard_conflict',
  );
  expect(triage(rule + '\n\nThe preceding paragraph is obsolete.')).toBe(
    'insufficient_evidence',
  );
  expect(triage(rule, 'Remote platform specialist')).not.toBe('hard_conflict');
  expect(triage(rule, 'The listing has been replaced')).toBe(
    'insufficient_evidence',
  );
});

it('requires current primary duties and a complete non-target role', () => {
  const duties =
    'Your sole primary duties are preparing statutory accounts and reconciling general ledger accounts.';
  expect(triage(duties)).toBe('professional_out_of_scope');
  expect(
    triage(
      'In your previous role, your sole primary duties were preparing statutory accounts and reconciling general ledger accounts. Your new primary duty is ownership of backend services.',
    ),
  ).not.toBe('professional_out_of_scope');
  expect(
    triage(duties + '\n\nYou operate the distributed message broker.'),
  ).not.toBe('professional_out_of_scope');
});
