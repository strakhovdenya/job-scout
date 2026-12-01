import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  candidateProfileIdentitySchema,
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
} from '../index.ts';

function fixtureProfile(): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/profile.json', import.meta.url),
      'utf8',
    ),
  );
}

function syntheticProfile() {
  return candidateProfileSchema.parse(fixtureProfile());
}

const countryCodes = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ ' +
  'BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ ' +
  'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY ' +
  'HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY ' +
  'MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
  'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY ' +
  'QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ ' +
  'TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ ' +
  'VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');

describe('candidate profile contract', () => {
  it('validates the v1 profile and canonical effective identity', () => {
    const profile = syntheticProfile();
    const expected = {
      schemaVersion: 1,
      profileRevision: 'synthetic-v1',
      sha256: hashIngestionJson(profile),
    };
    expect(candidateProfileIdentitySchema.safeParse(expected).success).toBe(
      true,
    );
    expect(getCandidateProfileIdentity(profile)).toStrictEqual({
      kind: 'ok',
      value: expected,
    });
    expect(profile.experience.map(({ id, tier }) => ({ id, tier }))).toEqual([
      { id: 'api-production', tier: 'commercial_production' },
      { id: 'data-independent', tier: 'independent' },
      { id: 'react-portfolio', tier: 'portfolio' },
      { id: 'sql-training', tier: 'training' },
    ]);
    const reversed = {
      ...profile,
      directions: {
        primary: profile.directions.primary.toReversed().map((direction) => ({
          ...direction,
          technologyAliases: direction.technologyAliases.toReversed(),
          contextTerms: direction.contextTerms.toReversed(),
        })),
        additional: profile.directions.additional,
      },
      experience: profile.experience.toReversed().map((record) => ({
        ...record,
        technologies: record.technologies.toReversed(),
        capabilities: record.capabilities.toReversed(),
      })),
      transferableSkills: profile.transferableSkills
        .toReversed()
        .map((skill) => ({
          ...skill,
          experienceIds: skill.experienceIds.toReversed(),
        })),
      hardConstraints: profile.hardConstraints.toReversed(),
      softPreferences: profile.softPreferences.toReversed(),
      seniorities: profile.seniorities.toReversed(),
      languages: profile.languages.toReversed(),
      work: {
        ...profile.work,
        authorization: profile.work.authorization.toReversed(),
        arrangements: profile.work.arrangements.toReversed(),
        employment: profile.work.employment.toReversed(),
      },
    };
    expect(getCandidateProfileIdentity(reversed)).toStrictEqual({
      kind: 'ok',
      value: expected,
    });
    const [first, ...others] = profile.directions.primary;
    if (!first) {
      throw new Error('Missing fixture direction');
    }
    const edited = {
      ...profile,
      directions: {
        ...profile.directions,
        primary: [
          { ...first, responsibilities: first.responsibilities.toReversed() },
          ...others,
        ],
      },
    };
    const changed = getCandidateProfileIdentity(edited);
    expect(changed.kind).toBe('ok');
    if (changed.kind === 'ok') {
      expect(changed.value.profileRevision).toBe(expected.profileRevision);
      expect(changed.value.sha256).not.toBe(expected.sha256);
    }
  });

  it('accepts all 249 assigned countries for each country-bearing field', () => {
    const profile = syntheticProfile();
    expect(new Set(countryCodes).size).toBe(249);
    for (const country of countryCodes) {
      expect(
        candidateProfileSchema.safeParse({
          ...profile,
          work: {
            ...profile.work,
            country,
            authorization: [{ country, state: 'unknown' }],
          },
          hardConstraints: [
            {
              kind: 'eligible_work_country',
              id: 'country-test',
              countries: [country],
            },
          ],
          softPreferences: [
            { kind: 'preferred_employer_regions', regions: [country] },
          ],
        }).success,
        country,
      ).toBe(true);
    }
  });

  it.each(['gb', ' GB', 'GB ', 'UK', 'EU', 'SU', 'XK', 'ZZ', 'GBR', 'G1', ''])(
    'rejects unsupported profile country %j in all four locations',
    (country) => {
      const profile = syntheticProfile();
      const inputs = [
        [{ ...profile, work: { ...profile.work, country } }, 'profile.work'],
        [
          {
            ...profile,
            work: {
              ...profile.work,
              authorization: [{ country, state: 'unknown' }],
            },
          },
          'profile.work',
        ],
        [
          {
            ...profile,
            hardConstraints: [
              {
                kind: 'eligible_work_country',
                id: 'country-test',
                countries: [country],
              },
            ],
          },
          'profile.hardConstraints',
        ],
        [
          {
            ...profile,
            softPreferences: [
              { kind: 'preferred_employer_regions', regions: [country] },
            ],
          },
          'profile.softPreferences',
        ],
      ] as const;
      for (const [input, field] of inputs) {
        expect(getCandidateProfileIdentity(input)).toStrictEqual({
          kind: 'unresolved',
          problem: { code: 'invalid_profile', field },
        });
      }
    },
  );

  it('normalizes language tags and material text while filling omitted nullable values', () => {
    const profile = syntheticProfile();
    const [direction] = profile.directions.primary;
    const [experience] = profile.experience;
    if (!direction || !experience) {
      throw new Error('Missing profile fixture evidence');
    }
    const {
      locality: _locality,
      hybridRadiusKm: _radius,
      ...work
    } = profile.work;
    const { fromMonth: _from, toMonth: _to, ...entry } = experience;
    const actual = candidateProfileSchema.parse({
      ...profile,
      work,
      directions: {
        primary: [{ ...direction, label: ' Cafe\u0301 ' }],
        additional: [],
      },
      experience: [entry],
      transferableSkills: [],
      languages: [{ tag: 'en-gb', level: { kind: 'unknown' } }],
    });
    expect(actual.work).toMatchObject({ locality: null, hybridRadiusKm: null });
    expect(actual.experience[0]).toMatchObject({
      fromMonth: null,
      toMonth: null,
    });
    expect(actual.languages).toStrictEqual([
      {
        tag: 'en-GB',
        level: { kind: 'unknown' },
        workingUse: null,
        improving: null,
      },
    ]);
    expect(actual.directions.primary[0]?.label).toBe('Café');
  });

  it('rejects duplicate IDs, contradictory ranges and dangling references using safe fields', () => {
    const profile = syntheticProfile();
    const [direction] = profile.directions.primary;
    const [experience] = profile.experience;
    if (!direction || !experience) {
      throw new Error('Missing profile fixture evidence');
    }
    const inputs = [
      [
        'profile.directions',
        { directions: { primary: [direction], additional: [direction] } },
      ],
      ['profile.directions', { directions: { primary: [], additional: [] } }],
      [
        'profile.directions',
        {
          directions: {
            primary: [{ ...direction, responsibilities: [] }],
            additional: [],
          },
        },
      ],
      [
        'profile.directions',
        {
          directions: {
            primary: [
              { ...direction, technologyAliases: ['Café', 'Cafe\u0301'] },
            ],
            additional: [],
          },
        },
      ],
      [
        'profile.experience',
        {
          experience: [
            { ...experience, fromMonth: '2021-01', toMonth: '2020-12' },
          ],
        },
      ],
      [
        'profile.experience',
        { experience: [{ ...experience, fromMonth: '2020-13' }] },
      ],
      [
        'profile.transferableSkills',
        {
          transferableSkills: [
            { label: 'Automation', experienceIds: ['missing'] },
          ],
        },
      ],
      [
        'profile.transferableSkills',
        {
          transferableSkills: [
            {
              label: 'Automation',
              experienceIds: [experience.id, experience.id],
            },
          ],
        },
      ],
      [
        'profile.languages',
        {
          languages: [
            { tag: 'en', level: { kind: 'cefr', low: 'C2', high: 'B1' } },
          ],
        },
      ],
      [
        'profile.languages',
        { languages: [{ tag: 'en', level: { kind: 'native', low: 'B1' } }] },
      ],
      [
        'profile.hardConstraints',
        {
          hardConstraints: [
            { id: 'one', kind: 'eligible_work_country', countries: ['PL'] },
            { id: 'two', kind: 'eligible_work_country', countries: ['DE'] },
          ],
        },
      ],
      [
        'profile.softPreferences',
        {
          softPreferences: [
            { kind: 'preferred_work_modes', modes: ['remote'] },
            { kind: 'preferred_work_modes', modes: ['onsite'] },
          ],
        },
      ],
      [
        'profile.work',
        {
          work: {
            ...profile.work,
            authorization: [
              { country: 'PL', state: 'unknown' },
              { country: 'PL', state: 'authorized' },
            ],
          },
        },
      ],
    ] as const;
    for (const [field, patch] of inputs) {
      expect(
        getCandidateProfileIdentity({ ...profile, ...patch }),
      ).toStrictEqual({
        kind: 'unresolved',
        problem: { code: 'invalid_profile', field },
      });
    }
  });

  it('bounds direction and text collections and reports safe version and unknown-key failures', () => {
    const profile = syntheticProfile();
    const [direction] = profile.directions.primary;
    if (!direction) {
      throw new Error('Missing fixture direction');
    }
    const directions = Array.from({ length: 16 }, (_, index) => ({
      ...direction,
      id: 'fixture-' + String(index),
    }));
    const atLimit = {
      ...profile,
      directions: {
        primary: directions,
        additional: [{ ...direction, label: 'é'.repeat(96) }],
      },
    };
    expect(candidateProfileSchema.safeParse(atLimit).success).toBe(true);
    expect(
      candidateProfileSchema.safeParse({
        ...atLimit,
        directions: {
          ...atLimit.directions,
          primary: [...directions, direction],
        },
      }).success,
    ).toBe(false);
    expect(
      candidateProfileSchema.safeParse({
        ...atLimit,
        directions: {
          ...atLimit.directions,
          additional: [{ ...direction, label: 'é'.repeat(96) + 'x' }],
        },
      }).success,
    ).toBe(false);
    expect(
      getCandidateProfileIdentity({ ...profile, schemaVersion: 2 }),
    ).toStrictEqual({
      kind: 'unresolved',
      problem: {
        code: 'unsupported_profile_version',
        field: 'profile.schemaVersion',
      },
    });
    const accessor = vi.fn(() => 'SYNTHETIC_SENTINEL');
    const hostile = Object.defineProperty({ ...profile }, 'foreign_sentinel', {
      enumerable: true,
      get: accessor,
    });
    expect(getCandidateProfileIdentity(hostile)).toStrictEqual({
      kind: 'unresolved',
      problem: { code: 'invalid_profile', field: 'profile' },
    });
    expect(accessor).not.toHaveBeenCalled();
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const injected = { ...profile, [key]: { marker: 'SYNTHETIC_SENTINEL' } };
      expect(candidateProfileSchema.safeParse(injected).success).toBe(false);
    }
  });

  it('reaches and accepts the positive strict schema boundary', () => {
    const minimal = {
      schemaVersion: 1,
      profileRevision: 'demo-1',
      directions: {
        primary: [
          {
            id: 'web',
            label: 'Web',
            responsibilities: ['Build web interfaces'],
            technologyAliases: [],
            contextTerms: [],
          },
        ],
        additional: [],
      },
      experience: [],
      transferableSkills: [],
      work: {
        country: 'TW',
        authorization: [],
        arrangements: [],
        employment: [],
      },
      seniorities: [],
      languages: [],
      hardConstraints: [],
      softPreferences: [],
    };
    expect(candidateProfileSchema.safeParse(minimal).success).toBe(true);
  });

  it('accepts named collection limits and rejects a single extra entry', () => {
    const profile = syntheticProfile();
    const [direction] = profile.directions.primary;
    const [experience] = profile.experience;
    if (!direction || !experience) {
      throw new Error('Missing fixture profile evidence');
    }
    const list = (length: number) =>
      Array.from({ length }, (_unused, index) => 'fixture-' + String(index));
    const controls = [
      [
        16,
        (length: number) => ({
          directions: {
            primary: profile.directions.primary,
            additional: list(length).map((id) => ({ ...direction, id })),
          },
        }),
      ],
      [
        16,
        (length: number) => ({
          directions: {
            primary: [{ ...direction, responsibilities: list(length) }],
            additional: [],
          },
        }),
      ],
      [
        16,
        (length: number) => ({
          directions: {
            primary: [{ ...direction, technologyAliases: list(length) }],
            additional: [],
          },
        }),
      ],
      [
        32,
        (length: number) => ({
          transferableSkills: [],
          experience: list(length).map((id) => ({ ...experience, id })),
        }),
      ],
      [
        32,
        (length: number) => ({
          transferableSkills: list(length).map((label) => ({
            label,
            experienceIds: [experience.id],
          })),
        }),
      ],
      [
        16,
        (length: number) => ({
          languages: list(length).map((_entry, index) => ({
            tag: 'en-x-case' + String(index),
            level: { kind: 'unknown' },
            improving: null,
            workingUse: null,
          })),
        }),
      ],
      [
        16,
        (length: number) => ({
          work: {
            ...profile.work,
            authorization: countryCodes
              .slice(0, length)
              .map((country) => ({ country, state: 'unknown' })),
          },
        }),
      ],
      [
        16,
        (length: number) => ({
          hardConstraints: [
            {
              kind: 'eligible_work_country',
              id: 'list-case',
              countries: countryCodes.slice(0, length),
            },
          ],
        }),
      ],
    ] as const;
    for (const [limit, input] of controls) {
      expect(
        candidateProfileSchema.safeParse({ ...profile, ...input(limit) })
          .success,
      ).toBe(true);
      expect(
        candidateProfileSchema.safeParse({ ...profile, ...input(limit + 1) })
          .success,
      ).toBe(false);
    }
  });
});
