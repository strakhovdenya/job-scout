import type { SourceHealth } from '@job-scout/core';
import type { Lease } from '@job-scout/firestore';
import { expect, it, vi } from 'vitest';
import type { SourceGet } from './config.ts';
import { synchronizeJobicyStatus } from './run.ts';
import {
  fixtureSettings,
  observedAt,
  policyRevision,
  runId,
} from './test-fixtures/jobicy-feed/settings.ts';

type Dependencies = Parameters<typeof synchronizeJobicyStatus>[1];
type Candidate = Awaited<
  ReturnType<Dependencies['repository']['listStatusCandidates']>
>[number];

const lease: Lease = {
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  generation: 1,
  token: '530735e9-e0ef-48b9-907a-80ae8bca07c4',
  expiresAt: '2026-11-30T10:08:00.000Z',
};
const settings = {
  kind: 'fixture_ready',
  source: 'jobicy',
  mode: 'offline',
  enabled: true,
  policyState: 'allowed',
  policyRevision,
  blockReason: null,
  settings: fixtureSettings,
  snapshot: fixtureSettings,
} as const;
const idleTrack = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastUsefulPartialAt: null,
  consecutiveFailures: 0,
  lastErrorClass: null,
  retryNotBefore: null,
};
const health: SourceHealth = {
  source: 'jobicy',
  collection: {
    ...idleTrack,
    consecutiveFailures: 2,
    retryNotBefore: '2026-11-30T10:07:00.000Z',
  },
  status: idleTrack,
  consecutiveOperationalFailures: 2,
  blockedReason: null,
  suspensionReason: null,
  retryReceiptUncertain: null,
  statusApplication: { batch: null, recoveryRequired: false },
};

function candidate(
  id: number,
  lastStatusAttemptAt: string | null = null,
  firstSeenAt = observedAt,
): Candidate {
  return {
    identity: {
      source: 'jobicy',
      externalId: String(id),
      recordId: id.toString(16).padStart(64, '0'),
    },
    lastStatusAttemptAt,
    firstSeenAt,
  };
}

function fixture(
  candidates: readonly Candidate[],
  sourceHealth = health,
  deadlineMs = 210_000,
) {
  const repository = {
    readHealth: vi
      .fn<Dependencies['repository']['readHealth']>()
      .mockResolvedValue([sourceHealth]),
    listStatusCandidates: vi
      .fn<Dependencies['repository']['listStatusCandidates']>()
      .mockResolvedValue(candidates),
    commitStatus: vi
      .fn<Dependencies['repository']['commitStatus']>()
      .mockImplementation(async ({ checks }) => {
        await Promise.resolve();
        const pendingCount = checks.filter(
          (check) => check.kind === 'pending',
        ).length;
        return {
          kind: 'committed',
          delta: { appliedCount: checks.length - pendingCount, pendingCount },
        };
      }),
    finishStatusRecovery:
      vi.fn<Dependencies['repository']['finishStatusRecovery']>(),
  };
  const get = vi.fn<SourceGet>().mockImplementation(async ({ url }) => {
    await Promise.resolve();
    const ids = new URL(url).searchParams.get('ids')?.split(',') ?? [];
    const body = new TextEncoder().encode(
      JSON.stringify({
        success: true,
        statusCode: 200,
        checkedAt: observedAt,
        jobCount: ids.length,
        jobs: ids.map((id) => ({ id: Number(id), status: 'active' })),
      }),
    );
    return { ok: true, body, headersAt: observedAt };
  });
  const deps = {
    repository,
    getForBatch: vi.fn<Dependencies['getForBatch']>().mockReturnValue(get),
    now: () => observedAt,
    elapsedMs: () => 0,
    deadlineMs,
  };
  return { deps, get, repository };
}

it.each([1, 100, 101, 2_800])(
  'batches retained identities fairly under status ceiling waits and deadline',
  async (size) => {
    const ordered = Array.from({ length: size }, (_, index) =>
      candidate(index + 1),
    );
    const { deps, get, repository } = fixture([...ordered].reverse());
    const result = await synchronizeJobicyStatus(
      { lease, runId, settings, signal: new AbortController().signal },
      deps,
    );
    const batches = deps.getForBatch.mock.calls.map(
      ([context]) => context.requestedRecordIds,
    );
    expect(batches).toHaveLength(Math.ceil(size / 100));
    expect(batches.every((ids) => ids.length >= 1 && ids.length <= 100)).toBe(
      true,
    );
    expect(batches.flat()).toEqual(
      ordered.map(({ identity }) => identity.recordId),
    );
    expect(get).toHaveBeenCalledTimes(batches.length);
    const chunks = repository.commitStatus.mock.calls.map(
      ([input]) => input.checks,
    );
    expect(
      chunks.every((checks) => checks.length > 0 && checks.length <= 25),
    ).toBe(true);
    expect(chunks.flat().map(({ recordId }) => recordId)).toEqual(
      batches.flat(),
    );
    expect(result).toMatchObject({
      appliedCount: size,
      pendingCount: 0,
      recoveryRequired: false,
    });
    expect(repository.finishStatusRecovery).not.toHaveBeenCalled();
  },
);

it('prioritizes never-attempted IDs and breaks attempt ties by first-seen and ID', async () => {
  const earlier = '2026-11-29T10:00:00.000Z';
  const recent = '2026-11-30T09:00:00.000Z';
  const ordered = [
    candidate(9, null, earlier),
    candidate(1),
    candidate(2),
    candidate(8, earlier, earlier),
    candidate(3, earlier),
    candidate(4, earlier),
    candidate(5, recent, earlier),
  ];
  const { deps } = fixture([...ordered].reverse());
  await synchronizeJobicyStatus(
    { lease, runId, settings, signal: new AbortController().signal },
    deps,
  );
  expect(deps.getForBatch.mock.calls[0]?.[0].requestedRecordIds).toEqual(
    ordered.map(({ identity }) => identity.recordId),
  );
});

it.each(['deadline', 'rate wait', 'cancelled'] as const)(
  'leaves members unsent on %s',
  async (stop) => {
    const status =
      stop === 'rate wait'
        ? { ...idleTrack, retryNotBefore: '2026-11-30T10:07:00.000Z' }
        : idleTrack;
    const { deps, get, repository } = fixture(
      [candidate(1)],
      { ...health, status },
      stop === 'deadline' ? 0 : 210_000,
    );
    const controller = new AbortController();
    if (stop === 'cancelled') {
      controller.abort();
    }
    const result = await synchronizeJobicyStatus(
      { lease, runId, settings, signal: controller.signal },
      deps,
    );
    expect(result.appliedCount).toBe(0);
    expect(deps.getForBatch).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(repository.commitStatus).not.toHaveBeenCalled();
  },
);

it('stops after an uncertain application and leaves later batches unsent', async () => {
  const candidates = Array.from({ length: 101 }, (_, index) =>
    candidate(index + 1),
  );
  const { deps, get, repository } = fixture(candidates);
  repository.commitStatus.mockResolvedValueOnce({
    kind: 'uncertain',
    reason: 'commit_uncertain',
  });
  const result = await synchronizeJobicyStatus(
    { lease, runId, settings, signal: new AbortController().signal },
    deps,
  );
  expect(result).toMatchObject({
    appliedCount: 0,
    recoveryRequired: true,
  });
  expect(result.stopCodes).toContain('commit_uncertain');
  expect(get).toHaveBeenCalledOnce();
  expect(repository.commitStatus).toHaveBeenCalledOnce();
  expect(repository.finishStatusRecovery).not.toHaveBeenCalled();
});

it('does not send a later batch when a 429 wait exhausts the remaining deadline', async () => {
  const candidates = Array.from({ length: 101 }, (_, index) =>
    candidate(index + 1),
  );
  const deadlineMs = 2_000;
  const { deps, get } = fixture(candidates, health, deadlineMs);
  let elapsedMs = 0;
  get.mockImplementationOnce(() => {
    elapsedMs = deadlineMs;
    return Promise.resolve({
      ok: false,
      error: { kind: 'rate_wait' },
      httpStatus: 429,
    });
  });
  const result = await synchronizeJobicyStatus(
    { lease, runId, settings, signal: new AbortController().signal },
    { ...deps, elapsedMs: () => elapsedMs },
  );
  expect(result.appliedCount).toBe(0);
  expect(deps.getForBatch).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledOnce();
});
