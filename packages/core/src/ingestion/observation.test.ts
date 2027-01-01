import {
  deriveRecordId,
  sourceIdentitySchema,
  vacancyContentSchema,
  vacancyObservationSchema,
  type RecordId,
  type SourceIdentity,
  type VacancyContent,
  type VacancyObservation,
} from '../index.ts';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';

const recordId: RecordId =
  '8b2b4bef9af2e2c2b0551607ae7a10ad8a8c676adae1d7313799ebdf142f0606';
const identity: SourceIdentity = {
  source: 'jobicy',
  externalId: '17',
  recordId,
};
const content: VacancyContent = {
  title: 'Platform Engineer',
  employerName: 'Synthetic Junction',
  sourceEmployerKey: null,
  description: {
    coverage: 'missing',
    format: null,
    original: null,
    text: null,
  },
  locationText: null,
  workLocation: { kind: 'unknown' },
  timezones: { kind: 'unknown' },
  employerCountry: { kind: 'unknown' },
  postingLanguage: { kind: 'unknown' },
  requiredLanguages: { kind: 'unknown' },
  contractualEligibility: { kind: 'unknown' },
  employmentTypes: null,
  seniority: null,
  application: {
    destination: null,
    applicationEmail: null,
    generalContactEmail: null,
  },
};
const observation: VacancyObservation = {
  identity,
  origin: {
    sourceName: 'Jobicy',
    listingUrl: null,
    attributionUrl: 'https://jobicy.com/',
    policyRevision: 'policy-fixture',
    runId: '6e35a436-b8a7-4c9c-a6f5-21cf501f1066',
  },
  observedAt: '2026-11-30T10:00:00.000Z',
  content,
  publishedAt: null,
  sourceUpdatedAt: null,
  expiresAt: null,
  diagnostics: [],
};

it('derives lowercase SHA-256 from the UTF-8 JSON source and external ID tuple', () => {
  const externalId = 'synthetic café';

  expect(deriveRecordId('jobicy', '17')).toBe(recordId);
  expect(deriveRecordId('jobicy', '17')).toBe(recordId);
  expect(deriveRecordId('himalayas', externalId)).toBe(
    '8c6f5fbea4162ba239f42113b954fa6fdc4437963e5de4aa38b3482a16b4cf54',
  );
});

it('accepts exact Jobicy and Himalayas external IDs with their recomputed hashes', () => {
  const guidIdentity: SourceIdentity = {
    source: 'himalayas',
    externalId:
      'https://himalayas.app/companies/example/jobs/platform-engineer',
    recordId:
      'a0c4eba4b0249f969b69a99232f13d7149b8376bdd286ca0a7ce344d0fdea9f9',
  };

  expect(sourceIdentitySchema.safeParse(identity)).toStrictEqual({
    success: true,
    data: identity,
  });
  expect(sourceIdentitySchema.safeParse(guidIdentity)).toStrictEqual({
    success: true,
    data: guidIdentity,
  });
});

it('rejects a Himalayas status API URL as a GUID even with its own tuple hash', () => {
  const externalId =
    'https://himalayas.app/jobs/api/companies/example/jobs/platform-engineer';
  const recordId =
    '9d30f07bcccf3975868f81e3d6955fe575418512cb63f00fcafcf060a34ab6b0';

  expect(
    sourceIdentitySchema.safeParse({
      source: 'himalayas',
      externalId,
      recordId,
    }).success,
  ).toBe(false);
});

it.each([
  {
    name: 'non-HTTPS',
    externalId: 'http://himalayas.app/companies/example/jobs/fixture',
  },
  {
    name: 'oversized',
    externalId: `https://himalayas.app/companies/example/jobs/${'x'.repeat(2_048)}`,
  },
])(
  'rejects a $name Himalayas GUID even with its own tuple hash',
  ({ externalId }) => {
    const recordId = createHash('sha256')
      .update(JSON.stringify(['himalayas', externalId]), 'utf8')
      .digest('hex');

    expect(
      sourceIdentitySchema.safeParse({
        source: 'himalayas',
        externalId,
        recordId,
      }).success,
    ).toBe(false);
  },
);

it.each(['0', '-1', '017', '+17', '1e2', '1.5', '9007199254740992'])(
  'rejects Jobicy external ID %j even with its own tuple hash',
  (externalId) => {
    const digest = createHash('sha256')
      .update(JSON.stringify(['jobicy', externalId]), 'utf8')
      .digest('hex');

    expect(
      sourceIdentitySchema.safeParse({
        source: 'jobicy',
        externalId,
        recordId: digest,
      }).success,
    ).toBe(false);
  },
);

it.each([
  { externalId: 17 },
  { recordId: '0'.repeat(64) },
  { recordId: recordId.toUpperCase() },
  { source: 'himalayas' },
  { extraIdentityField: true },
])('rejects malformed, mismatched and extra identity data %j', (change) => {
  expect(
    sourceIdentitySchema.safeParse({ ...identity, ...change }).success,
  ).toBe(false);
});

it('preserves explicit unknown content and independently nullable observation dates', () => {
  expect(vacancyContentSchema.safeParse(content)).toStrictEqual({
    success: true,
    data: content,
  });
  expect(vacancyObservationSchema.safeParse(observation)).toStrictEqual({
    success: true,
    data: observation,
  });
  const published = { ...observation, publishedAt: '2026-11-29T12:30:00.000Z' };
  expect(vacancyObservationSchema.safeParse(published)).toStrictEqual({
    success: true,
    data: published,
  });
});

it.each([
  { title: '' },
  { title: 'x'.repeat(301) },
  { employerName: 'x'.repeat(201) },
  { locationText: 'é'.repeat(257) },
  { sourceEmployerKey: undefined },
  {
    description: {
      coverage: 'missing',
      format: null,
      original: null,
      text: 'unexpected',
    },
  },
  {
    description: {
      coverage: 'full_as_supplied',
      format: 'text',
      original: 'é'.repeat(32_769),
      text: 'excerpt',
    },
  },
  { timezones: { kind: 'offsets', hours: [0, 0] } },
  { timezones: { kind: 'offsets', hours: [14.5] } },
  { application: { ...content.application, applicationEmail: undefined } },
  { providerMetadata: { source: 'fixture' } },
])(
  'rejects content outside the strict normalized contract (row %#)',
  (change) => {
    expect(
      vacancyContentSchema.safeParse({ ...content, ...change }).success,
    ).toBe(false);
  },
);

it.each([
  { observedAt: '2026-02-30T10:00:00.000Z' },
  { expiresAt: undefined },
  { origin: { ...observation.origin, runId: 'not-a-uuid' } },
  { identity: { ...identity, externalId: '18' } },
  { raw: { untrusted: true } },
])('rejects invalid observation data %j', (change) => {
  expect(
    vacancyObservationSchema.safeParse({ ...observation, ...change }).success,
  ).toBe(false);
});

it('validates greenhouse composite externalId format', () => {
  const hashGreenhouse = (externalId: string) =>
    createHash('sha256')
      .update(JSON.stringify(['greenhouse', externalId]), 'utf8')
      .digest('hex');

  for (const validExternalId of [
    'acmecloud:10042',
    'a:1',
    'acme_cloud-1:987654321',
    `${'a'.repeat(64)}:${'9'.repeat(19)}`,
  ]) {
    const candidate = {
      source: 'greenhouse',
      externalId: validExternalId,
      recordId: hashGreenhouse(validExternalId),
    };
    expect(
      sourceIdentitySchema.safeParse(candidate),
      validExternalId,
    ).toStrictEqual({
      success: true,
      data: candidate,
    });
  }

  for (const invalidExternalId of [
    '10042',
    'acmecloud:',
    ':10042',
    'acmecloud:0',
    'acmecloud:010042',
    'acmecloud:-10042',
    'acmecloud:abc',
    'acmecloud:10042:extra',
    'AcmeCloud:10042',
    '../acme:10042',
    'acme cloud:10042',
    `${'a'.repeat(65)}:10042`,
    `acmecloud:${'1'.repeat(20)}`,
  ]) {
    expect(
      sourceIdentitySchema.safeParse({
        source: 'greenhouse',
        externalId: invalidExternalId,
        recordId: hashGreenhouse(invalidExternalId),
      }).success,
      invalidExternalId,
    ).toBe(false);
  }

  expect(
    sourceIdentitySchema.safeParse({
      source: 'greenhouse',
      externalId: 'acmecloud:10042',
      recordId: '0'.repeat(64),
    }).success,
  ).toBe(false);
});

it('validates ashby externalId format in vacancy observations', () => {
  const hashAshby = (externalId: string) =>
    createHash('sha256')
      .update(JSON.stringify(['ashby', externalId]), 'utf8')
      .digest('hex');

  for (const validExternalId of [
    'acme-cloud:8f3c2d10-4b7a-4e91-9a12-123456789abc',
    'Acme.IO:job_123',
    'org_1:a',
  ]) {
    const ashbyIdentity = {
      source: 'ashby',
      externalId: validExternalId,
      recordId: hashAshby(validExternalId),
    };
    expect(
      sourceIdentitySchema.safeParse(ashbyIdentity),
      validExternalId,
    ).toStrictEqual({
      success: true,
      data: ashbyIdentity,
    });

    expect(
      vacancyObservationSchema.safeParse({
        ...observation,
        identity: ashbyIdentity,
        origin: {
          ...observation.origin,
          sourceName: 'Ashby',
          listingUrl: 'https://jobs.ashbyhq.com/acme-cloud/8f3c2d10',
          attributionUrl: 'https://www.ashbyhq.com/',
        },
      }).success,
      validExternalId,
    ).toBe(true);
  }

  for (const invalidExternalId of [
    '8f3c2d10-4b7a-4e91-9a12-123456789abc',
    'acme-cloud:',
    ':8f3c2d10',
    '../acme:8f3c2d10',
    'acme..cloud:8f3c2d10',
    'acme/cloud:8f3c2d10',
    'acme cloud:8f3c2d10',
    'acme-cloud:job with space',
    `${'a'.repeat(65)}:job-1`,
  ]) {
    expect(
      sourceIdentitySchema.safeParse({
        source: 'ashby',
        externalId: invalidExternalId,
        recordId: hashAshby(invalidExternalId),
      }).success,
      invalidExternalId,
    ).toBe(false);
  }

  expect(
    sourceIdentitySchema.safeParse({
      source: 'ashby',
      externalId: 'acme-cloud:8f3c2d10-4b7a-4e91-9a12-123456789abc',
      recordId: '0'.repeat(64),
    }).success,
  ).toBe(false);
});

it('validates Lever source identity format', () => {
  const hashLever = (externalId: string) =>
    createHash('sha256')
      .update(JSON.stringify(['lever', externalId]), 'utf8')
      .digest('hex');

  for (const validExternalId of [
    'acme-eu:a1b2c3d4-5e6f-4789-8abc-1234567890ef',
    'Acme.IO:job_123',
    'org_1:a',
  ]) {
    const derivedRecordId = deriveRecordId('lever', validExternalId);
    expect(derivedRecordId).toBe(hashLever(validExternalId));

    const leverIdentity = {
      source: 'lever',
      externalId: validExternalId,
      recordId: derivedRecordId,
    };
    expect(
      sourceIdentitySchema.safeParse(leverIdentity),
      validExternalId,
    ).toStrictEqual({
      success: true,
      data: leverIdentity,
    });

    expect(
      vacancyObservationSchema.safeParse({
        ...observation,
        identity: leverIdentity,
        origin: {
          ...observation.origin,
          sourceName: 'Lever',
          listingUrl:
            'https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef',
          attributionUrl: 'https://www.lever.co/',
        },
      }).success,
      validExternalId,
    ).toBe(true);
  }

  for (const invalidExternalId of [
    'a1b2c3d4-5e6f-4789-8abc-1234567890ef',
    'acme-eu:',
    ':a1b2c3d4',
    '../bad:a1b2c3d4',
    'acme..eu:a1b2c3d4',
    'acme/eu:a1b2c3d4',
    'acme eu:a1b2c3d4',
    'acme-eu:job with space',
    'acme-eu:job\tid',
    `${'a'.repeat(65)}:job-1`,
  ]) {
    expect(
      sourceIdentitySchema.safeParse({
        source: 'lever',
        externalId: invalidExternalId,
        recordId: hashLever(invalidExternalId),
      }).success,
      invalidExternalId,
    ).toBe(false);
  }

  expect(
    sourceIdentitySchema.safeParse({
      source: 'lever',
      externalId: 'acme-eu:a1b2c3d4-5e6f-4789-8abc-1234567890ef',
      recordId: '0'.repeat(64),
    }).success,
  ).toBe(false);
});
