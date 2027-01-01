import { expect, it, vi } from 'vitest';
import type { FeedPageInput, SourceGet } from '../../config.ts';
import {
  feedEnvelope,
  firstCursor,
  fixtureVacancy,
} from '../../test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  policyRevision,
  runId,
} from '../../test-fixtures/jobicy-feed/settings.ts';
import { normalizeJobicyVacancy } from './jobicy-vacancy.ts';
import { jobicyFeedAdapter } from './jobicy.ts';

vi.mock(import('./jobicy-vacancy.ts'), { spy: true });

const input: FeedPageInput<'jobicy'> = {
  settings: fixtureSettings,
  cursor: null,
  remainingItems: 100,
  observedAt,
  runId,
  policyRevision,
};

function respondWith(envelope: unknown): SourceGet {
  const body = new TextEncoder().encode(JSON.stringify(envelope));
  return () => Promise.resolve({ ok: true, body, headersAt: observedAt });
}

it.each([
  { total: 51, allowance: 100 },
  { total: 2, allowance: 1 },
])(
  'rejects $total returned jobs before calling the normalizer with allowance $allowance',
  async ({ total, allowance }) => {
    const normalize = vi.mocked(normalizeJobicyVacancy);
    normalize.mockClear();
    const jobs = Array.from({ length: total }, () => fixtureVacancy);
    const rejectedPage = await jobicyFeedAdapter.readPage(
      { ...input, remainingItems: allowance },
      respondWith(feedEnvelope(jobs, firstCursor)),
    );

    expect(normalize).not.toHaveBeenCalled();
    expect(rejectedPage).toStrictEqual({
      ok: false,
      returnedCount: total,
      error: { kind: 'over_delivery' },
    });

    const acceptedPage = await jobicyFeedAdapter.readPage(
      input,
      respondWith(feedEnvelope([fixtureVacancy])),
    );
    expect(acceptedPage.ok).toBe(true);
    expect(normalize).toHaveBeenCalledExactlyOnceWith(fixtureVacancy, input);
  },
);

it('rejects a commercial marker even when the returned count is trustworthy', async () => {
  const response = { ...feedEnvelope([fixtureVacancy]), total_request_cost: 0 };
  const page = await jobicyFeedAdapter.readPage(input, respondWith(response));

  expect(page).toStrictEqual({
    ok: false,
    returnedCount: 1,
    error: { kind: 'access_denied' },
  });
});

it('keeps malformed UTF-8 distinct from a decoded empty page', async () => {
  const page = await jobicyFeedAdapter.readPage(input, () =>
    Promise.resolve({
      ok: true,
      body: Uint8Array.of(0xc3, 0x28),
      headersAt: observedAt,
    }),
  );

  expect(page).toStrictEqual({
    ok: false,
    returnedCount: null,
    error: { kind: 'invalid_envelope' },
  });
});

it.each([
  { kind: 'timeout', expected: 'timeout' },
  { kind: 'unrecognized_synthetic_error', expected: 'transport' },
])(
  'projects the safe error code for a logical GET failure with kind $kind',
  async ({ kind, expected }) => {
    const error = { kind, responseBody: 'synthetic private response text' };
    const page = await jobicyFeedAdapter.readPage(input, () =>
      Promise.resolve({ ok: false, error, httpStatus: 503 }),
    );

    expect(page).toStrictEqual({
      ok: false,
      returnedCount: null,
      error: { kind: expected },
    });
  },
);
