import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  prepareRankingInputV1,
  screeningVacancyInputSchema,
  type RankingVacancyV1,
} from './index.ts';
import example from './test-fixtures/ranking/example.json' with { type: 'json' };

const source = screeningVacancyInputSchema.parse(example.vacancy);
const vacancy: RankingVacancyV1 = {
  ...source,
  datasetId: 'f53eb14d-6853-4725-9bb0-32115aa4fb5b',
  campaignId: 'synthetic-ranking',
  caseId: 'synthetic-backend',
};

function prepared(profile: unknown, subject = vacancy) {
  const result = prepareRankingInputV1(profile, subject);
  expect(result.kind).toBe('ok');
  if (result.kind !== 'ok') {
    throw new Error('Synthetic ranking input must be admitted');
  }
  return result.value;
}

function vacancyDescription(text: string): RankingVacancyV1 {
  return {
    ...vacancy,
    observation: {
      ...vacancy.observation,
      content: {
        ...vacancy.observation.content,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: text,
          text,
        },
      },
    },
  };
}

it('renders the approved profile bytes and preserves evidence semantics', () => {
  const profile = candidateProfileSchema.parse(example.profile);
  const identity = getCandidateProfileIdentity(profile);
  if (identity.kind !== 'ok') {
    throw new Error('Expected a valid normative profile identity');
  }
  const actual = prepared(profile);
  expect(actual.schemaVersion).toBe('ranking-v1');
  expect(actual.rankingInputText).toBe(JSON.stringify(example.oracle.user));
  expect(actual.identity).toMatchObject({
    caseId: vacancy.caseId,
    campaignId: vacancy.campaignId,
    datasetId: vacancy.datasetId,
    revision: vacancy.revision,
    projectionVersion: 'ranking-profile-text-v1',
    profile: identity.value,
  });
  expect(actual.identity.inputSha256).toBe(
    'be0093982c100691bf17d40aa4a83bb9649516b391bb38227c3f84f101d314f2',
  );
  const rendered = example.oracle.profile;
  expect(Buffer.byteLength(rendered)).toBe(2215);
  expect(createHash('sha256').update(rendered).digest('hex')).toBe(
    '46f77457e60294482d8b753b79f86acfadfc20f5f06bd62c9bc04e043751712c',
  );
  expect(rendered).not.toMatch(/\r|\ufeff|[\t ]$/mu);
  expect(rendered.endsWith('\n')).toBe(false);

  const permuted = structuredClone(example.profile);
  permuted.experience.reverse();
  permuted.experience.forEach(({ technologies, capabilities }) => {
    technologies.reverse();
    capabilities.reverse();
  });
  permuted.work.authorization.reverse();
  permuted.work.arrangements.reverse();
  permuted.work.employment.reverse();
  permuted.languages.reverse();
  permuted.hardConstraints.reverse();
  permuted.softPreferences.reverse();
  permuted.transferableSkills.reverse();
  expect(prepared(permuted)).toEqual(actual);

  const reordered = structuredClone(example.profile);
  const primary = reordered.directions.primary[0];
  if (!primary) {
    throw new Error('The normative source must have a primary direction');
  }
  primary.responsibilities.reverse();
  expect(prepared(reordered).rankingInputText).toBe(
    actual.rankingInputText.replace(
      'Build APIs, Maintain integrations.',
      'Maintain integrations, Build APIs.',
    ),
  );

  const revised = structuredClone(example.profile);
  revised.profileRevision = 'synthetic-rank-revised';
  revised.work.locality = 'Krakow';
  revised.work.hybridRadiusKm = 49;
  const revisedExperience = revised.experience.find(
    ({ id }) => id === 'api-production',
  );
  if (!revisedExperience) {
    throw new Error('The normative source must have commercial experience');
  }
  revisedExperience.fromMonth = '2023-02';
  const withLocalChanges = prepared(revised);
  expect(withLocalChanges.rankingInputText).toBe(actual.rankingInputText);
  expect(withLocalChanges.identity.profile.sha256).not.toBe(
    actual.identity.profile.sha256,
  );
  expect(actual.rankingInputText).not.toMatch(
    /Warsaw|2023-01|2025-01|hybridRadiusKm|withheld/iu,
  );
});

it('uses the fixed empty labels and retains independent geographic rules', () => {
  const empty = prepared({
    ...example.profile,
    directions: { primary: example.profile.directions.primary, additional: [] },
    experience: [],
    transferableSkills: [],
    work: {
      country: 'PL',
      authorization: [],
      arrangements: [],
      employment: [],
    },
    seniorities: [],
    languages: [],
    hardConstraints: [],
    softPreferences: [],
  });
  const user: unknown = JSON.parse(empty.rankingInputText);
  expect(user).toMatchObject({
    profile: [
      'Professional experience',
      '- No experience entries supplied.',
      '',
      'Technical and transferable skills',
      '- The entries above establish confirmed technical experience at the stated tiers. Technologies associated with the interests below do not by themselves establish experience.',
      '- No transferable skills supplied.',
      '',
      'Professional interests',
      '- Primary direction backend: Build APIs, Maintain integrations. Associated technologies: Node.js, TypeScript. Context: HTTP services.',
      '',
      'Acceptable work locations',
      "- The profile's recorded work country is PL.",
      '- No closed work-country rule supplied.',
      '',
      'Legal work authorization',
      '- No authorization entries supplied.',
      '- Authorization for any other country is not stated. An acceptable work location does not establish legal work authorization.',
      '',
      'Employment preferences and constraints',
      '- Listed employment arrangements: not stated.',
      '- Listed work arrangements: not stated.',
      '- Hybrid eligibility is unknown.',
      '',
      'Other relevant profile information',
      '- Seniority levels: not stated.',
      '- No language preferences supplied.',
      '- No other soft preferences supplied.',
    ].join('\n'),
    profileRefs: ['direction:backend'],
  });
  const multiple = prepared({
    ...example.profile,
    hardConstraints: [
      { kind: 'eligible_work_country', id: 'z-pl-only', countries: ['PL'] },
      ...example.profile.hardConstraints,
    ],
  });
  const multipleUser: unknown = JSON.parse(multiple.rankingInputText);
  const geographicRules: unknown = expect.stringContaining(
    'Hard geographic rule b-country: Work locations are limited to DE, PL. No other work country is acceptable under this rule.\n' +
      '- Hard geographic rule z-pl-only: Work locations are limited to PL. No other work country is acceptable under this rule.',
  );
  expect(multipleUser).toMatchObject({
    profile: geographicRules,
    profileRefs: [...example.oracle.user.profileRefs, 'rule:z-pl-only'],
  });
});

it('prepares one safe exact vacancy or defers without losing material meaning', () => {
  const first =
    'SQL is preferred, not required. Remote work is available from Poland except during onboarding.';
  const second =
    'EU work authorization must be confirmed. Sponsorship is not stated.';
  const supplied = vacancyDescription(
    first + '\n\nContact: inbox@example.invalid\n\n' + second,
  );
  supplied.observation.content.application = {
    destination: {
      url: 'https://apply.example.invalid/private',
      kind: 'employer_ats',
    },
    applicationEmail: 'apply@example.invalid',
    generalContactEmail: 'general@example.invalid',
  };
  supplied.observation.content.requiredLanguages = {
    kind: 'stated',
    text: 'English is required except for asynchronous work.',
    field: 'languages',
  };
  const actual = prepared(example.profile, supplied);
  expect(Object.isFrozen(actual)).toBe(true);
  expect(Object.isFrozen(actual.identity)).toBe(true);
  expect(Object.isFrozen(actual.identity.profile)).toBe(true);
  expect(() => Object.assign(actual.identity, { caseId: 'changed' })).toThrow(
    TypeError,
  );
  const oracle = example.oracle.user.vacancies[0];
  if (!oracle) {
    throw new Error('A singleton oracle is required');
  }
  const user: unknown = JSON.parse(actual.rankingInputText);
  expect(user).toEqual({
    profile: example.oracle.profile,
    profileRefs: example.oracle.user.profileRefs,
    vacancies: [
      {
        coverage: 'full_as_supplied',
        facts: oracle.facts.map((fact) =>
          fact.kind === 'required_languages'
            ? {
                ...fact,
                value: {
                  kind: 'stated',
                  text: 'English is required except for asynchronous work.',
                },
              }
            : fact,
        ),
        id: 'p1',
        segments: [
          {
            field: 'title',
            segmentId: 'title',
            text: 'Backend integration engineer',
          },
          { field: 'description', segmentId: 'd-1', text: first },
          { field: 'description', segmentId: 'd-3', text: second },
        ],
      },
    ],
  });
  expect(actual.rankingInputText).not.toContain('example.invalid');
});

it.each([
  [
    'embedded link',
    'Work eligibility exceptions are defined at https://unknown.example.invalid/terms.',
    'Work eligibility exceptions are defined at [url].',
  ],
  [
    'embedded email',
    'An authorization exception applies to staff identified by private@example.invalid.',
    'An authorization exception applies to staff identified by [email].',
  ],
])(
  'sanitizes %s in model text without dropping the vacancy',
  (_case, description, expected) => {
    const actual = prepareRankingInputV1(
      example.profile,
      vacancyDescription(description),
    );
    expect(actual.kind).toBe('ok');
    if (actual.kind === 'ok') {
      expect(actual.value.rankingInputText).toContain(expected);
      expect(actual.value.rankingInputText).not.toContain('example.invalid');
    }
  },
);

it.each([
  [
    'embedded phone',
    'Eligibility is limited to the team reached by phone +48 123 456 789.',
  ],
  [
    'embedded credential',
    'The onboarding condition is password: synthetic-inert-secret.',
  ],
])(
  'defers %s when removal would change a material condition',
  (_case, description) => {
    expect(
      prepareRankingInputV1(example.profile, vacancyDescription(description)),
    ).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'unsafe_input' },
    });
  },
);

it('defers multibyte and escaped input requiring truncation', () => {
  const paragraph = 'Build “Łódź” APIs and process JSON "events". '.repeat(31);
  const description = Array.from({ length: 32 }, () => paragraph.trim()).join(
    '\n\n',
  );
  expect(Buffer.byteLength(description)).toBeGreaterThan(40_960);
  expect(
    prepareRankingInputV1(example.profile, vacancyDescription(description)),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'projection_too_large' },
  });
});
