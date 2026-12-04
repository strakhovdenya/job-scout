import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  candidateProfileSchema,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  screeningVacancyInputSchema,
  validateScreeningDecisionV3,
  type Result,
  type ScreeningMemberV3,
} from '../index.ts';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

const profile = candidateProfileSchema.parse(fixture('profile.json'));
const [seed] = z
  .object({
    cases: z.array(z.object({ vacancy: screeningVacancyInputSchema })),
  })
  .parse(fixture('tuning.inputs.json')).cases;
if (!seed) {
  throw new Error('Missing synthetic vacancy');
}
const template = seed.vacancy;
const duty = 'Build HTTP APIs in Node.js.';

function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error(result.problem.code);
  }
  return result.value;
}

function assess(
  paragraphs: readonly string[],
  member: Partial<ScreeningMemberV3> = {},
) {
  const text = paragraphs.join('\n\n');
  const basis = accepted(
    prepareScreeningBasis(profile, {
      ...template,
      observation: {
        ...template.observation,
        content: {
          ...template.observation.content,
          workLocation: { kind: 'unknown' },
          description: {
            coverage: 'full_as_supplied',
            format: 'text',
            original: text,
            text,
          },
        },
      },
    }),
  );
  return validateScreeningDecisionV3(
    accepted(prepareScreeningContextV3(profile, [basis])),
    {
      id: 'p1',
      outcome: 'worth_exploring',
      links: [
        {
          relation: 'supports',
          profileRefs: ['direction:backend'],
          refs: ['d-1'],
        },
      ],
      conditionRefs: [],
      technical: [],
      critical: [],
      ...member,
    },
  );
}

it('gives twelve distinct spans structural credit and thirteen a structural failure', () => {
  const source = Array.from({ length: 13 }, () => duty);
  const claims = source.slice(1).map(
    (_, index) =>
      ({
        name: 'Node.js',
        role: 'responsibility',
        requirement: 'unspecified',
        polarity: 'affirmed',
        ref: 'd-' + String(index + 2),
      }) as const,
  );
  expect(assess(source, { technical: claims.slice(1) })).toMatchObject({
    kind: 'ok',
    structuralValid: true,
  });
  expect(assess(source, { technical: claims })).toMatchObject({
    kind: 'unresolved',
    structuralValid: false,
    problem: { code: 'schema_violation' },
  });
});

it('distinguishes invalid link combinations from unresolved source references', () => {
  const support = {
    relation: 'supports',
    profileRefs: ['direction:backend'],
    refs: ['d-1'],
  } as const;
  for (const member of [
    { links: [{ ...support, profileRefs: [] }] },
    { outcome: 'skip', links: [support] },
  ] satisfies Partial<ScreeningMemberV3>[]) {
    expect(assess([duty], member)).toMatchObject({
      kind: 'unresolved',
      structuralValid: false,
    });
  }
  expect(
    assess([duty], { links: [{ ...support, refs: ['d-2'] }] }),
  ).toMatchObject({
    kind: 'unresolved',
    structuralValid: true,
  });
});

it('withholds an unconditional remote offer when its source qualifies the same arrangement', () => {
  const offer = 'Remote work is offered.';
  const qualifier = 'Remote work is available only after the probation period.';
  const claim = {
    kind: 'work_arrangement',
    relation: 'offered',
    values: ['remote'],
    level: '',
    ref: 'd-2',
  } as const;
  expect(assess([duty, offer], { critical: [claim] })).toMatchObject({
    kind: 'ok',
    factualEvidence: [{ claim, disposition: 'verified' }],
  });
  const result = assess([duty, offer, qualifier], {
    critical: [claim],
    conditionRefs: ['d-3'],
  });
  expect(result).toMatchObject({
    kind: 'ok',
    factualEvidence: [{ claim, disposition: 'unsupported' }],
    value: {
      outcome: 'worth_exploring',
      critical: [],
    },
  });
  expect(accepted(result).reasons).toContain('“' + qualifier + '”');
});

it('keeps a technology mention without proven modality in raw evidence only', () => {
  const claim = {
    name: 'Python',
    role: 'qualification',
    requirement: 'required',
    polarity: 'affirmed',
    ref: 'd-2',
  } as const;
  expect(
    assess([duty, 'Python experience is not necessary.'], {
      technical: [claim],
    }),
  ).toMatchObject({
    kind: 'ok',
    rawTechnical: [{ claim, disposition: 'unsupported' }],
    value: { outcome: 'worth_exploring', technical: [] },
  });
});

it('preserves explicit work-country exclusivity alongside an unrelated technical condition', () => {
  expect(
    assess(
      [
        'Work is permitted only from Finland.',
        'Retry the queue operation if the first call times out.',
      ],
      {
        outcome: 'skip',
        links: [
          {
            relation: 'conflicts',
            profileRefs: ['rule:b-country'],
            refs: ['d-1'],
          },
        ],
        critical: [
          {
            kind: 'work_countries',
            relation: 'only',
            values: ['FI'],
            level: '',
            ref: 'd-1',
          },
        ],
      },
    ),
  ).toMatchObject({ kind: 'ok', value: { outcome: 'skip' } });
});

it.each([
  'French is preferred.',
  'French B2 is required.',
  'Remote work from Germany is explicitly permitted.',
  'Work is permitted only from Germany.',
  'Work authorization in Germany is required.',
  'Remote work is offered.',
])(
  'requires professional evidence for a role conflict citing %s',
  (condition) => {
    const unrelatedDuty = 'Maintain payroll ledgers and process invoices.';
    const conflict = {
      relation: 'conflicts',
      profileRefs: ['direction:backend'],
      refs: ['d-1'],
    } as const;
    expect(
      assess([condition, unrelatedDuty], {
        outcome: 'skip',
        links: [conflict],
      }),
    ).toMatchObject({
      kind: 'unresolved',
      structuralValid: true,
    });
    expect(
      assess([condition, unrelatedDuty], {
        outcome: 'skip',
        links: [{ ...conflict, refs: ['d-1', 'd-2'] }],
      }),
    ).toMatchObject({ kind: 'ok', value: { outcome: 'skip' } });
  },
);
