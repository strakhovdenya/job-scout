import { expect, it, vi } from 'vitest';
import type {
  FeedPageInput,
  ItemResult,
  PageResult,
  SourceGet,
} from '../../config.ts';
import {
  exactDescription,
  inertHtml,
  oversizedDescription,
  twoParagraphs,
  unreadableHtml,
} from '../../test-fixtures/jobicy-feed/descriptions.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
  invalidEnvelopeBody,
  listingUrl,
  mixedSiblingsEnvelope,
  overDeliveredEnvelope,
} from '../../test-fixtures/jobicy-feed/envelopes.ts';
import { expectFeedRequest } from '../../test-fixtures/jobicy-feed/requests.ts';
import {
  fixturePolicy,
  fixtureSettings,
  observedAt,
  policyRevision,
  runId,
} from '../../test-fixtures/jobicy-feed/settings.ts';
import { jobicyFeedAdapter } from './jobicy.ts';

const pageInput: FeedPageInput<'jobicy'> = {
  settings: fixtureSettings,
  cursor: null,
  remainingItems: 100,
  observedAt,
  runId,
  policyRevision,
};

const getReturningBytes = (body: Uint8Array) =>
  vi.fn<SourceGet>().mockResolvedValue({
    ok: true,
    body,
    headersAt: '2026-11-30T10:00:01.000Z',
  });

const getReturningEnvelope = (envelope: unknown) =>
  getReturningBytes(new TextEncoder().encode(JSON.stringify(envelope)));

const readObservations = (page: PageResult) => {
  expect(page.ok).toBe(true);
  if (!page.ok) {
    throw new Error('Expected an accepted feed envelope');
  }
  return page.items.map((item) => {
    if (!item.ok) {
      throw new Error(`Expected an observation, received ${item.diagnostic}`);
    }
    return item.observation;
  });
};

const expectSafeFailure = (page: PageResult, returnedCount: number | null) => {
  expect(page.ok).toBe(false);
  if (page.ok) {
    throw new Error('Expected the feed envelope to be rejected');
  }
  expect(page.returnedCount).toBe(returnedCount);
  expect(Object.keys(page).sort()).toStrictEqual([
    'error',
    'ok',
    'returnedCount',
  ]);
  expect(Object.keys(page.error)).toStrictEqual(['kind']);
  expect(page.error.kind).toMatch(/^[a-z][a-z0-9_]*$/);
};

const expectRejectedItem = (item: ItemResult | undefined) => {
  expect(item?.ok).toBe(false);
  if (item?.ok !== false) {
    throw new Error('Expected the malformed item to be rejected');
  }
  expect(Object.keys(item).sort()).toStrictEqual(['diagnostic', 'ok']);
  expect(item.diagnostic).toMatch(/^[a-z][a-z0-9_]*$/);
};

it('reads an advancing empty page with separate fixed-profile logical GETs', async () => {
  const firstGet = getReturningEnvelope({
    ...feedEnvelope([], firstCursor),
    appliedFilters: {
      ...fixtureSettings.filters,
      harmlessFutureFilter: 'synthetic',
    },
    additiveEnvelopeField: 'synthetic',
  });
  const secondGet = getReturningEnvelope({
    ...feedEnvelope([]),
    appliedFilters: { ...fixtureSettings.filters, cursor: firstCursor },
  });

  expect(jobicyFeedAdapter.key).toBe('jobicy');
  const first = await jobicyFeedAdapter.readPage(pageInput, firstGet);
  expect(first).toStrictEqual({
    ok: true,
    returnedCount: 0,
    items: [],
    next: { kind: 'opaque', value: firstCursor },
  });
  if (!first.ok) {
    throw new Error('Expected an advancing empty page');
  }
  const second = await jobicyFeedAdapter.readPage(
    { ...pageInput, cursor: first.next, remainingItems: 1 },
    secondGet,
  );

  expect(second).toStrictEqual({
    ok: true,
    returnedCount: 0,
    items: [],
    next: null,
  });
  expect(firstGet).toHaveBeenCalledTimes(1);
  expect(secondGet).toHaveBeenCalledTimes(1);
  expectFeedRequest(firstGet.mock.calls[0]?.[0], null);
  expectFeedRequest(secondGet.mock.calls[0]?.[0], firstCursor);
});

it('sends no logical GET with zero remaining allowance', async () => {
  const get = vi.fn<SourceGet>();

  await jobicyFeedAdapter.readPage({ ...pageInput, remainingItems: 0 }, get);

  expect(get).not.toHaveBeenCalled();
});

it('accounts decoded over-delivery without normalizing or continuing', async () => {
  const get = getReturningEnvelope(overDeliveredEnvelope);

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(page).toStrictEqual({
    ok: false,
    returnedCount: 51,
    error: { kind: 'over_delivery' },
  });
  expect(get).toHaveBeenCalledTimes(1);
  expectFeedRequest(get.mock.calls[0]?.[0], null);
});

it('rejects jobs beyond remaining allowance without changing the request count', async () => {
  const get = getReturningEnvelope(
    feedEnvelope([fixtureVacancy, null], firstCursor),
  );

  const page = await jobicyFeedAdapter.readPage(
    { ...pageInput, remainingItems: 1 },
    get,
  );

  expect(page).toStrictEqual({
    ok: false,
    returnedCount: 2,
    error: { kind: 'over_delivery' },
  });
  expect(get).toHaveBeenCalledTimes(1);
  expectFeedRequest(get.mock.calls[0]?.[0], null);
});

it.each([
  { name: 'truncated JSON', get: () => getReturningBytes(invalidEnvelopeBody) },
  {
    name: 'non-array jobs',
    get: () => getReturningEnvelope({ ...feedEnvelope([]), jobs: null }),
  },
  {
    name: 'missing jobs',
    get: () => getReturningEnvelope({ success: true, statusCode: 200 }),
  },
])('keeps the count unknown for $name', async ({ get: makeGet }) => {
  const get = makeGet();

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expectSafeFailure(page, null);
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([
  { name: 'false success', change: { success: false } },
  { name: 'wrong status', change: { statusCode: 503 } },
  { name: 'missing API version', change: { apiVersion: undefined } },
  { name: 'jobCount mismatch', change: { jobCount: 0 } },
  { name: 'hasMore without cursor', change: { hasMore: true } },
  { name: 'cursor without hasMore', change: { nextCursor: firstCursor } },
  { name: 'empty continuation', change: { nextCursor: '', hasMore: true } },
  {
    name: 'oversized continuation',
    change: { nextCursor: 'c'.repeat(4_097), hasMore: true },
  },
  { name: 'echoed count mismatch', change: { appliedFilters: { count: 25 } } },
  {
    name: 'echoed geo mismatch',
    change: { appliedFilters: { geo: 'anywhere' } },
  },
  {
    name: 'echoed industry mismatch',
    change: { appliedFilters: { industry: 'design' } },
  },
])(
  'keeps the decoded count without accepting jobs for $name',
  async ({ change }) => {
    const get = getReturningEnvelope({
      ...feedEnvelope([fixtureVacancy]),
      ...change,
    });

    const page = await jobicyFeedAdapter.readPage(pageInput, get);

    expectSafeFailure(page, 1);
    expect(get).toHaveBeenCalledTimes(1);
  },
);

it('rejects a conflicting echoed cursor with an exact decoded count', async () => {
  const get = getReturningEnvelope({
    ...feedEnvelope([fixtureVacancy]),
    appliedFilters: { cursor: 'different-synthetic-cursor' },
  });

  const page = await jobicyFeedAdapter.readPage(
    { ...pageInput, cursor: { kind: 'opaque', value: firstCursor } },
    get,
  );

  expectSafeFailure(page, 1);
  expect(get).toHaveBeenCalledTimes(1);
  expectFeedRequest(get.mock.calls[0]?.[0], firstCursor);
});

it('refuses a numeric cursor for the opaque Jobicy profile', async () => {
  const get = vi.fn<SourceGet>();

  const page = await jobicyFeedAdapter.readPage(
    { ...pageInput, cursor: { kind: 'page', value: 2 } },
    get,
  );

  expectSafeFailure(page, null);
  expect(get).not.toHaveBeenCalled();
});

it('propagates a logical failure safely with no decoded count or follow-up request', async () => {
  const error = { kind: 'timeout' };
  const get = vi
    .fn<SourceGet>()
    .mockResolvedValue({ ok: false, error, httpStatus: null });

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(page).toStrictEqual({ ok: false, returnedCount: null, error });
  expect(get).toHaveBeenCalledTimes(1);
});

it('normalizes valid siblings with attribution safe links and unknown facts', async () => {
  const get = getReturningEnvelope(mixedSiblingsEnvelope);

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(page).toMatchObject({ ok: true, returnedCount: 5, next: null });
  if (!page.ok) {
    throw new Error('Expected the valid siblings to survive');
  }
  const [official, invalidId, invalidTitle, invalidEmployer, unknowns] =
    page.items;
  expect(page.items).toHaveLength(5);
  expect(official).toMatchObject({
    ok: true,
    observation: {
      identity: {
        source: 'jobicy',
        externalId: '17',
        recordId:
          '8b2b4bef9af2e2c2b0551607ae7a10ad8a8c676adae1d7313799ebdf142f0606',
      },
      origin: {
        sourceName: 'Jobicy',
        listingUrl,
        attributionUrl: fixturePolicy.attribution.url,
        policyRevision,
        runId,
      },
      observedAt,
      publishedAt: '2026-11-29T12:30:00.000Z',
      sourceUpdatedAt: null,
      content: {
        title: fixtureVacancy.jobTitle,
        employerName: fixtureVacancy.companyName,
        locationText: fixtureVacancy.jobGeo,
        workLocation: { kind: 'wording', text: fixtureVacancy.jobGeo },
        timezones: { kind: 'unknown' },
        employmentTypes: fixtureVacancy.jobType,
        seniority: ['Senior'],
        application: {
          destination: { url: listingUrl, kind: 'aggregator' },
          applicationEmail: null,
          generalContactEmail: null,
        },
      },
    },
  });
  for (const invalid of [invalidId, invalidTitle, invalidEmployer]) {
    expectRejectedItem(invalid);
  }
  expect(unknowns).toMatchObject({
    ok: true,
    observation: {
      identity: {
        source: 'jobicy',
        externalId: '9007199254740991',
        recordId:
          'e9dcdefffa05ad02e31ab55cbafbe110f89a818ecad2acf5860deabadca69a4a',
      },
      origin: {
        sourceName: 'Jobicy',
        listingUrl: null,
        attributionUrl: fixturePolicy.attribution.url,
      },
      publishedAt: null,
      sourceUpdatedAt: null,
      content: {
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
      },
    },
  });
  if (unknowns?.ok !== true) {
    throw new Error('Expected the observation with unknown optional facts');
  }
  expect(unknowns.observation.diagnostics.length).toBeGreaterThan(0);
  expect(get).toHaveBeenCalledTimes(1);
});

it.each([
  'unparseable fixture URL',
  'http://jobicy.com/jobs/17-fixture',
  'https://fixture:fixture@jobicy.com/jobs/17-fixture',
])(
  'records an unusable supplied listing URL %j without dropping the vacancy',
  async (url) => {
    const get = getReturningEnvelope(
      feedEnvelope([{ ...fixtureVacancy, url }]),
    );

    const page = await jobicyFeedAdapter.readPage(pageInput, get);

    const [observation] = readObservations(page);
    expect(observation).toMatchObject({
      origin: {
        listingUrl: null,
        attributionUrl: fixturePolicy.attribution.url,
      },
      content: { application: { destination: null } },
    });
    expect(observation?.diagnostics).toEqual(
      expect.arrayContaining([expect.stringMatching(/url|destination|link/)]),
    );
  },
);

it('keeps paragraph boundaries in readable inert description text', async () => {
  const get = getReturningEnvelope(
    feedEnvelope([
      {
        ...fixtureVacancy,
        jobDescription: inertHtml,
        jobExcerpt: 'Fallback should stay unused',
      },
      { ...fixtureVacancy, id: 18, jobDescription: twoParagraphs },
    ]),
  );

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(
    readObservations(page).map(({ content }) => content.description),
  ).toStrictEqual([
    {
      coverage: 'full_as_supplied',
      format: 'html',
      original: inertHtml,
      text: twoParagraphs,
    },
    {
      coverage: 'full_as_supplied',
      format: 'text',
      original: twoParagraphs,
      text: twoParagraphs,
    },
  ]);
});

it('falls back to the available excerpt and preserves explicit missing coverage', async () => {
  const get = getReturningEnvelope(
    feedEnvelope([
      {
        ...fixtureVacancy,
        jobDescription: unreadableHtml,
        jobExcerpt: 'A usable excerpt.',
      },
      {
        ...fixtureVacancy,
        id: 18,
        jobDescription: '   ',
        jobExcerpt: 'Another excerpt.',
      },
      { ...fixtureVacancy, id: 19, jobDescription: unreadableHtml },
      { ...fixtureVacancy, id: 20, jobDescription: undefined },
    ]),
  );

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(
    readObservations(page).map(({ content }) => content.description),
  ).toStrictEqual([
    {
      coverage: 'excerpt_only',
      format: 'text',
      original: 'A usable excerpt.',
      text: 'A usable excerpt.',
    },
    {
      coverage: 'excerpt_only',
      format: 'text',
      original: 'Another excerpt.',
      text: 'Another excerpt.',
    },
    { coverage: 'missing', format: null, original: null, text: null },
    { coverage: 'missing', format: null, original: null, text: null },
  ]);
});

it('accepts exactly 64 KiB of UTF-8 and rejects only the oversized supplied sibling', async () => {
  const get = getReturningEnvelope(
    feedEnvelope([
      { ...fixtureVacancy, jobDescription: exactDescription },
      {
        ...fixtureVacancy,
        id: 18,
        jobDescription: oversizedDescription,
        jobExcerpt: 'Do not fall back',
      },
      {
        ...fixtureVacancy,
        id: 19,
        jobDescription: 'Another valid description.',
      },
    ]),
  );
  expect(Buffer.byteLength(exactDescription, 'utf8')).toBe(65_536);
  expect(Buffer.byteLength(oversizedDescription, 'utf8')).toBe(65_537);

  const page = await jobicyFeedAdapter.readPage(pageInput, get);

  expect(page).toMatchObject({ ok: true, returnedCount: 3, next: null });
  if (!page.ok) {
    throw new Error('Expected the valid siblings to survive');
  }
  expect(page.items).toHaveLength(3);
  expect(page.items[0]).toMatchObject({
    ok: true,
    observation: {
      content: {
        description: { original: exactDescription, text: exactDescription },
      },
    },
  });
  expectRejectedItem(page.items[1]);
  expect(page.items[2]).toMatchObject({
    ok: true,
    observation: { identity: { externalId: '19' } },
  });
});

it('accepts the exact allowed geo filter set regardless of order', async () => {
  for (const geo of ['anywhere,europe,germany', 'germany,europe,anywhere']) {
    const page = await jobicyFeedAdapter.readPage(
      pageInput,
      getReturningEnvelope({
        ...feedEnvelope([]),
        appliedFilters: { ...fixtureSettings.filters, geo },
      }),
    );
    expect(page).toStrictEqual({
      ok: true,
      returnedCount: 0,
      items: [],
      next: null,
    });
  }

  for (const geo of [
    'anywhere,europe,germany,france',
    'anywhere,europe',
    'anywhere,anywhere,europe',
  ]) {
    const page = await jobicyFeedAdapter.readPage(
      pageInput,
      getReturningEnvelope({
        ...feedEnvelope([]),
        appliedFilters: { ...fixtureSettings.filters, geo },
      }),
    );
    expectSafeFailure(page, 0);
    if (!page.ok) {
      expect(page.error.kind).toBe('invalid_envelope');
    }
  }
});

it('applies centralized prefilter before normalization while preserving over_delivery and cursor pagination', async () => {
  const prefilter = {
    titleIncludeKeywords: ['software engineer', 'developer'],
    titleExcludeKeywords: ['forward deployed', 'lead'],
    locationIncludeKeywords: ['germany', 'europe', 'anywhere'],
    seniorityExcludeKeywords: ['director', 'executive'],
  };

  const filtered = await jobicyFeedAdapter.readPage(
    { ...pageInput, prefilter },
    getReturningEnvelope(
      feedEnvelope(
        [
          // Dropped by titleExcludeKeywords ('forward deployed')
          {
            ...fixtureVacancy,
            id: 901,
            jobTitle: 'Forward Deployed Engineer',
            jobGeo: 'Europe',
          },
          // Dropped by seniorityExcludeKeywords ('director')
          {
            ...fixtureVacancy,
            id: 902,
            jobTitle: 'Software Engineer',
            jobGeo: 'Europe',
            jobLevel: 'Director',
          },
          // Dropped by locationIncludeKeywords ('United States')
          {
            ...fixtureVacancy,
            id: 903,
            jobTitle: 'Software Engineer',
            jobGeo: 'United States',
            jobLevel: 'Senior',
          },
          // Kept: matches titleIncludeKeywords, Europe, jobLevel 'Any' is fail-open
          {
            ...fixtureVacancy,
            id: 904,
            jobTitle: 'Senior Software Engineer',
            jobGeo: 'Europe',
            jobLevel: 'Any',
          },
        ],
        firstCursor,
      ),
    ),
  );

  expect(filtered.ok).toBe(true);
  if (!filtered.ok) {
    return;
  }
  expect(filtered.returnedCount).toBe(1);
  expect(filtered.items).toHaveLength(1);
  expect(filtered.next).toStrictEqual({ kind: 'opaque', value: firstCursor });
  const kept = readObservations(filtered);
  expect(kept[0]?.identity.externalId).toBe('904');

  // Page where every job is filtered out still advances nextCursor
  const emptyAfterFilter = await jobicyFeedAdapter.readPage(
    { ...pageInput, prefilter },
    getReturningEnvelope(
      feedEnvelope(
        [
          {
            ...fixtureVacancy,
            id: 905,
            jobTitle: 'Forward Deployed Engineer',
            jobGeo: 'Europe',
          },
        ],
        firstCursor,
      ),
    ),
  );
  expect(emptyAfterFilter).toStrictEqual({
    ok: true,
    returnedCount: 0,
    items: [],
    next: { kind: 'opaque', value: firstCursor },
  });

  // Raw over_delivery is still rejected even when prefilter would drop all jobs
  const over = await jobicyFeedAdapter.readPage(
    { ...pageInput, remainingItems: 1, prefilter },
    getReturningEnvelope(
      feedEnvelope(
        [
          { ...fixtureVacancy, id: 906, jobTitle: 'Forward Deployed Engineer' },
          { ...fixtureVacancy, id: 907, jobTitle: 'Lead AI Engineer' },
        ],
        firstCursor,
      ),
    ),
  );
  expect(over).toStrictEqual({
    ok: false,
    returnedCount: 2,
    error: { kind: 'over_delivery' },
  });
});
