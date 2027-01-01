import { describe, expect, it } from 'vitest';
import {
  encodeHimalayasEnvelope,
  himalayasTestSettings,
  makeHimalayasJob,
} from '../../test-fixtures/himalayas-feed/settings.ts';
import { himalayasFeedRequest, readHimalayasPage } from './himalayas.ts';

const baseInput = {
  settings: himalayasTestSettings,
  cursor: null,
  remainingItems: 20,
  observedAt: '2026-12-23T12:00:00.000Z',
  runId: '11111111-1111-4111-8111-111111111111',
  policyRevision: 'himalayas-test-v1',
};

describe('himalayas feed adapter', () => {
  it('builds search URL with q, country, sort and page', () => {
    const request = himalayasFeedRequest(himalayasTestSettings, 2);
    expect(request.source).toBe('himalayas');
    expect(request.phase).toBe('feed');
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(
      'https://himalayas.app/jobs/api/search',
    );
    expect(url.searchParams.get('q')).toBe('typescript');
    expect(url.searchParams.get('country')).toBe('DE');
    expect(url.searchParams.get('sort')).toBe('recent');
    expect(url.searchParams.get('page')).toBe('2');
  });

  it('normalizes structured country, timezone, expiryDate and pubDate', async () => {
    const result = await readHimalayasPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: baseInput.observedAt,
        body: encodeHimalayasEnvelope({
          totalCount: 25,
          offset: 0,
          limit: 20,
          jobs: [makeHimalayasJob()],
        }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.returnedCount).toBe(1);
    expect(result.next).toEqual({ kind: 'page', value: 2 });
    const item = result.items[0];
    expect(item?.ok).toBe(true);
    if (!item?.ok) {
      return;
    }
    const { observation } = item;
    expect(observation.identity.source).toBe('himalayas');
    expect(observation.content.sourceEmployerKey).toBe('acme-labs');
    expect(observation.content.workLocation).toEqual({
      kind: 'countries',
      values: ['DE', 'AT'],
    });
    expect(observation.content.timezones).toEqual({
      kind: 'offsets',
      hours: [1, 2],
    });
    expect(observation.content.application.destination).toEqual({
      url: 'https://himalayas.app/companies/acme-labs/jobs/senior-typescript-engineer',
      kind: 'aggregator',
    });
    // pubDate is documented as last update time (H3), not first publication.
    expect(observation.publishedAt).toBeNull();
    expect(observation.sourceUpdatedAt).toBe(
      new Date(1_766_500_000 * 1000).toISOString(),
    );
    expect(observation.expiresAt).toBe(
      new Date(1_769_000_000 * 1000).toISOString(),
    );
  });

  it('maps empty restriction arrays to worldwide and unrestricted timezones', async () => {
    const result = await readHimalayasPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: baseInput.observedAt,
        body: encodeHimalayasEnvelope({
          totalCount: 1,
          offset: 0,
          limit: 20,
          jobs: [
            makeHimalayasJob({
              locationRestrictions: [],
              timezoneRestrictions: [],
              pubDate: '2026-12-22T10:00:00Z',
              expiryDate: '2027-01-22T10:00:00Z',
            }),
          ],
        }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.next).toBeNull();
    const item = result.items[0];
    expect(item?.ok).toBe(true);
    if (!item?.ok) {
      return;
    }
    expect(item.observation.content.workLocation).toEqual({
      kind: 'worldwide',
    });
    expect(item.observation.content.timezones).toEqual({
      kind: 'unrestricted',
    });
    expect(item.observation.sourceUpdatedAt).toBe('2026-12-22T10:00:00.000Z');
    expect(item.observation.expiresAt).toBe('2027-01-22T10:00:00.000Z');
  });

  it('flags unsafe applicationLink and invalid guid cleanly', async () => {
    const result = await readHimalayasPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: baseInput.observedAt,
        body: encodeHimalayasEnvelope({
          totalCount: 2,
          offset: 0,
          limit: 20,
          jobs: [
            makeHimalayasJob({ guid: 'not-a-valid-guid' }),
            makeHimalayasJob({
              guid: 'https://himalayas.app/companies/acme-labs/jobs/backend-role',
              applicationLink: 'https://evil.example/apply',
            }),
          ],
        }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.items[0]).toEqual({
      ok: false,
      diagnostic: 'invalid_identity',
    });
    const second = result.items[1];
    expect(second?.ok).toBe(true);
    if (second?.ok) {
      expect(second.observation.diagnostics).toContain('unsafe_listing_url');
      expect(second.observation.origin.listingUrl).toBe(
        'https://himalayas.app/companies/acme-labs/jobs/backend-role',
      );
    }
  });

  it('rejects over-delivery and invalid JSON envelopes', async () => {
    const over = await readHimalayasPage(
      { ...baseInput, remainingItems: 1 },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: baseInput.observedAt,
          body: encodeHimalayasEnvelope({
            jobs: [makeHimalayasJob(), makeHimalayasJob()],
          }),
        }),
    );
    expect(over).toEqual({
      ok: false,
      returnedCount: 2,
      error: { kind: 'over_delivery' },
    });

    const invalid = await readHimalayasPage(baseInput, () =>
      Promise.resolve({
        ok: true,
        headersAt: baseInput.observedAt,
        body: new TextEncoder().encode('{broken'),
      }),
    );
    expect(invalid).toEqual({
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_envelope' },
    });
  });

  it('rejects opaque cursor when page cursor is expected', async () => {
    const result = await readHimalayasPage(
      { ...baseInput, cursor: { kind: 'opaque', value: 'abc' } },
      () => {
        throw new Error('should not fetch');
      },
    );
    expect(result).toEqual({
      ok: false,
      returnedCount: null,
      error: { kind: 'invalid_cursor' },
    });
  });

  it('applies centralized prefilter before normalization while preserving over_delivery and pagination', async () => {
    const prefilter = {
      titleIncludeKeywords: ['software engineer', 'typescript'],
      titleExcludeKeywords: ['lead', 'principal', 'fraud prevention'],
      locationIncludeKeywords: ['de', 'germany', 'remote'],
      seniorityExcludeKeywords: ['executive', 'intern'],
    };

    const filteredPage = await readHimalayasPage(
      { ...baseInput, prefilter },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: baseInput.observedAt,
          body: encodeHimalayasEnvelope({
            totalCount: 40,
            offset: 0,
            limit: 20,
            jobs: [
              // Dropped by titleExcludeKeywords ('lead')
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/lead-ai',
                title: 'Lead AI Engineer',
              }),
              // Dropped by titleExcludeKeywords ('fraud prevention')
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/fraud',
                title: 'Senior Fraud Prevention Engineer',
              }),
              // Dropped by seniorityExcludeKeywords ('executive')
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/exec-swe',
                title: 'Software Engineer',
                seniority: ['Executive'],
              }),
              // Dropped by locationIncludeKeywords ('US' only)
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/us-swe',
                title: 'Software Engineer',
                locationRestrictions: ['US'],
              }),
              // Kept: matches titleIncludeKeywords + country DE
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/kept-de',
                title: 'Senior Software Engineer',
                locationRestrictions: ['DE'],
                seniority: ['Senior'],
              }),
              // Kept: worldwide (empty locationRestrictions) + missing seniority (fail-open)
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/kept-ww',
                title: 'TypeScript Developer',
                locationRestrictions: [],
                seniority: undefined,
              }),
            ],
          }),
        }),
    );

    expect(filteredPage.ok).toBe(true);
    if (!filteredPage.ok) {
      return;
    }
    expect(filteredPage.returnedCount).toBe(2);
    expect(filteredPage.items).toHaveLength(2);
    expect(filteredPage.next).toEqual({ kind: 'page', value: 2 });

    // Page where all items are filtered out still advances pagination cursor
    const allFiltered = await readHimalayasPage(
      { ...baseInput, prefilter },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: baseInput.observedAt,
          body: encodeHimalayasEnvelope({
            totalCount: 40,
            offset: 0,
            limit: 20,
            jobs: [
              makeHimalayasJob({
                guid: 'https://himalayas.app/companies/acme-labs/jobs/principal-1',
                title: 'Principal Engineer, In-Store Retail Media',
              }),
            ],
          }),
        }),
    );
    expect(allFiltered.ok).toBe(true);
    if (allFiltered.ok) {
      expect(allFiltered.returnedCount).toBe(0);
      expect(allFiltered.items).toStrictEqual([]);
      expect(allFiltered.next).toEqual({ kind: 'page', value: 2 });
    }

    // Raw over_delivery is still rejected even when prefilter would drop all jobs
    const overDelivered = await readHimalayasPage(
      { ...baseInput, remainingItems: 1, prefilter },
      () =>
        Promise.resolve({
          ok: true,
          headersAt: baseInput.observedAt,
          body: encodeHimalayasEnvelope({
            jobs: [
              makeHimalayasJob({ title: 'Principal Engineer' }),
              makeHimalayasJob({ title: 'Lead AI Engineer' }),
            ],
          }),
        }),
    );
    expect(overDelivered).toEqual({
      ok: false,
      returnedCount: 2,
      error: { kind: 'over_delivery' },
    });
  });
});
