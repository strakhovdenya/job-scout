import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  candidateProfileSchema,
  prepareScreeningBasis,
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

it('omits a contact-only paragraph and retains ordinary numbers', () => {
  const result = prepareScreeningBasis(
    fixture('profile'),
    syntheticVacancy(
      'Maintain Node.js 24. Salary: 120,000.\n\nContact: +1 202-555-0147',
    ),
  );
  expect(result.kind).toBe('ok');
  if (result.kind === 'ok') {
    expect(result.value.input.vacancy.segments).toHaveLength(2);
    expect(result.value.input.vacancy.segments[1]?.text).toBe(
      'Maintain Node.js 24. Salary: 120,000.',
    );
  }
});

it('holds contact details in substantive vacancy and model-visible profile fields', () => {
  const input = syntheticVacancy(
    'Maintain the queue and call +1 202-555-0147 to verify each response.',
  );
  expect(prepareScreeningBasis(fixture('profile'), input)).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'unsafe_input' },
  });
  const profile = candidateProfileSchema.parse(fixture('profile'));
  const entry = profile.directions.primary[0];
  if (!entry) {
    throw new Error('Missing direction');
  }
  const modified = {
    ...profile,
    directions: {
      ...profile.directions,
      primary: [{ ...entry, responsibilities: ['Contact: +1 202-555-0147'] }],
    },
  };
  expect(
    prepareScreeningBasis(modified, syntheticVacancy('Maintain the queue.')),
  ).toMatchObject({ kind: 'unresolved', problem: { code: 'unsafe_input' } });
});

it.each(['Phone: 2025550147', 'Tel. +12025550147'])(
  'treats a labelled compact phone number as contact data (%s)',
  (contact) => {
    const duty = 'Maintain Node.js 24 and migrate ten-digit IDs by 2026-12-02.';
    const profile = fixture('profile');
    const contactOnly = prepareScreeningBasis(
      profile,
      syntheticVacancy(duty + '\n\n' + contact),
    );
    expect(contactOnly).toMatchObject({
      kind: 'ok',
      value: {
        input: {
          vacancy: {
            segments: [
              { field: 'title' },
              { field: 'description', text: duty },
            ],
          },
        },
      },
    });
    expect(
      prepareScreeningBasis(
        profile,
        syntheticVacancy(duty + ' Escalate failures to ' + contact + '.'),
      ),
    ).toMatchObject({ kind: 'unresolved', problem: { code: 'unsafe_input' } });
  },
);
