import { expect, it, vi } from 'vitest';
import type { SourceGet } from '../config.ts';
import {
  observedAt,
  policyRevision,
  runId,
} from '../test-fixtures/jobicy-feed/settings.ts';
import { jobicyFeedAdapter } from './jobicy.ts';

const headersAt = '2026-11-30T10:00:06.000Z';
const checkedAt = '2026-11-30T10:00:02.000Z';
const first = {
  source: 'jobicy',
  externalId: '17',
  recordId: 'a'.repeat(64),
} as const;
const second = {
  source: 'jobicy',
  externalId: '18',
  recordId: 'b'.repeat(64),
} as const;

const input = { records: [first, second], observedAt, runId, policyRevision };

function response(
  jobs: readonly unknown[],
  extra: Record<string, unknown> = {},
) {
  const body = new TextEncoder().encode(
    JSON.stringify({
      success: true,
      statusCode: 200,
      checkedAt,
      jobCount: jobs.length,
      jobs,
      ...extra,
    }),
  );
  return vi.fn<SourceGet>().mockResolvedValue({ ok: true, body, headersAt });
}

it('validates requested IDs and rejects invalid future or contradictory status evidence', async () => {
  const active = { id: 17, status: 'active' };
  const get = response([active]);
  await expect(
    jobicyFeedAdapter.checkStatus(input, get),
  ).resolves.toMatchObject({
    ok: true,
    checks: [
      {
        recordId: first.recordId,
        kind: 'evidence',
        evidence: {
          state: 'open',
          reason: 'jobicy_active',
          checkedAt: headersAt,
          providerCheckedAt: checkedAt,
        },
      },
      { recordId: second.recordId, kind: 'pending' },
    ],
  });
  expect(get).toHaveBeenCalledOnce();
  const request = get.mock.calls[0]?.[0];
  expect(request).toMatchObject({ source: 'jobicy', phase: 'status' });
  const url = new URL(request?.url ?? 'about:blank');
  expect(url.origin + url.pathname).toBe('https://jobicy.com/api/jobs/status');
  expect([...url.searchParams.entries()]).toEqual([['ids', '17,18']]);
});

it.each([
  {
    name: 'contradictory duplicate',
    jobs: [
      { id: 17, status: 'active' },
      { id: 17, status: 'closed' },
    ],
    metadata: {},
  },
  { name: 'unexpected ID', jobs: [{ id: 19, status: 'active' }], metadata: {} },
  {
    name: 'inconsistent count',
    jobs: [{ id: 17, status: 'active' }],
    metadata: { jobCount: 2 },
  },
  {
    name: 'unsuccessful envelope',
    jobs: [{ id: 17, status: 'active' }],
    metadata: { success: false },
  },
])('fails safely for $name', async ({ jobs, metadata }) => {
  const result = await jobicyFeedAdapter.checkStatus(
    input,
    response(jobs, metadata),
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.kind).toMatch(/^[a-z][a-z0-9_]*$/u);
  }
});

it.each([null, 'invalid', '2026-11-30T10:00:06.001Z'])(
  'cannot confirm evidence with provider time %s',
  async (providerTime) => {
    const result = await jobicyFeedAdapter.checkStatus(
      input,
      response([{ id: 17, status: 'active' }], { checkedAt: providerTime }),
    );
    if (result.ok) {
      expect(result.checks).toMatchObject([
        { recordId: first.recordId, kind: 'pending' },
        { recordId: second.recordId, kind: 'pending' },
      ]);
    } else {
      expect(result.error.kind).toMatch(/^[a-z][a-z0-9_]*$/u);
    }
  },
);

it('keeps an invalid requested member pending beside valid closed evidence', async () => {
  const get = response([
    { id: 17, status: 'unrecognized' },
    { id: 18, status: 'closed' },
  ]);
  await expect(
    jobicyFeedAdapter.checkStatus(input, get),
  ).resolves.toMatchObject({
    ok: true,
    checks: [
      { recordId: first.recordId, kind: 'pending' },
      {
        recordId: second.recordId,
        kind: 'evidence',
        evidence: { state: 'closed', reason: 'jobicy_closed' },
      },
    ],
  });
});

it.each([
  { name: 'duplicate IDs', records: [first, first] },
  { name: 'noninteger ID', records: [{ ...first, externalId: '17.5' }] },
  {
    name: '101 IDs',
    records: Array.from({ length: 101 }, (_, index) => ({
      ...first,
      externalId: String(index + 1),
      recordId: index.toString(16).padStart(64, '0'),
    })),
  },
])('rejects $name before scripted GET', async ({ records }) => {
  const get = response([]);
  await expect(
    jobicyFeedAdapter.checkStatus({ ...input, records }, get),
  ).resolves.toMatchObject({ ok: false });
  expect(get).not.toHaveBeenCalled();
});
