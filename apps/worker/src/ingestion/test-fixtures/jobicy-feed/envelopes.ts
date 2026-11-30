import { observedAt } from './settings.ts';

export const firstCursor = 'synthetic/page+2=';
export const laterCursor = 'synthetic/page+3=';

export const listingUrl =
  'https://jobicy.com/jobs/17-fixture?ref=synthetic#apply';
export const fixtureVacancy = {
  id: 17,
  jobTitle: 'Platform Engineer',
  companyName: 'Synthetic Junction',
  url: listingUrl,
  pubDate: '2026-11-29T13:30:00+01:00',
  jobDescription: '<p>Build an offline tool.</p>',
  jobGeo: 'Germany or Europe',
  jobType: ['Full-Time', 'Contract'],
  jobLevel: 'Senior',
};

export const feedEnvelope = (
  jobs: readonly unknown[],
  nextCursor: string | null = null,
) => ({
  success: true,
  statusCode: 200,
  apiVersion: '2.3.05',
  jobCount: jobs.length,
  nextCursor,
  hasMore: nextCursor !== null,
  jobs,
  lastUpdate: observedAt,
});

export const invalidEnvelopeBody = new TextEncoder().encode('{"jobs":[');
export const overDeliveredEnvelope = feedEnvelope(
  Array.from({ length: 51 }, () => null),
  firstCursor,
);
export const mixedSiblingsEnvelope = feedEnvelope([
  fixtureVacancy,
  { ...fixtureVacancy, id: 1.5 },
  { ...fixtureVacancy, id: 19, jobTitle: '   ' },
  { ...fixtureVacancy, id: 20, companyName: null },
  {
    id: Number.MAX_SAFE_INTEGER,
    jobTitle: 'Systems Engineer',
    companyName: 'Synthetic Crossing',
    url: 'https://unrelated.example/listing',
    pubDate: '2026-02-30T12:00:00Z',
    jobDescription: 'Requires German and offers worldwide hiring.',
    language: 'de',
    employerCountry: 'DE',
    applicationEmail: 'apply@synthetic.example',
  },
]);
