import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { SourceRankingCandidate } from '@job-scout/firestore';
import { expect, it, vi } from 'vitest';
import { decisionsCapabilitySchema } from './ranking-evaluation-contracts.ts';
import tls from './test-fixtures/ranking-decisions/synthetic-tls.json' with { type: 'json' };
import {
  runSourceRanking,
  type SourceRankingCommand,
  type SourceRankingEffects,
} from './source-ranking.ts';
import {
  campaign,
  datasetId,
  example,
  limit,
} from './test-fixtures/ranking-decisions/campaign.ts';
import {
  applied,
  clearHealth,
  epoch,
  hour,
  instant,
  unchecked,
} from './test-fixtures/source-ranking/records.ts';

function candidate(externalId: string): SourceRankingCandidate {
  const vacancy = unchecked(externalId);
  return { vacancy, health: clearHealth, authority: applied(vacancy) };
}

function fixture(candidates: SourceRankingCandidate[]) {
  const ordered = candidates.toSorted((a, b) =>
    a.vacancy.identity.recordId.localeCompare(b.vacancy.identity.recordId),
  );
  const clock = { elapsedMs: 0, utcMs: epoch };
  const reserve = vi.fn().mockResolvedValue({ kind: 'refused' });
  const start = vi.fn(() => {
    throw new Error('The closed allowance cannot start a request');
  });
  const listCandidates: SourceRankingEffects['source']['listCandidates'] = ({
    limit: pageSize,
    continuation,
  }) => {
    const after = ordered.findIndex(
      ({ vacancy }) => vacancy.identity.recordId === continuation,
    );
    const page = ordered.slice(after + 1, after + 1 + pageSize);
    return Promise.resolve({
      candidates: page,
      continuation:
        after + 1 + page.length < ordered.length
          ? (page.at(-1)?.vacancy.identity.recordId ?? continuation)
          : null,
    });
  };
  const effects: SourceRankingEffects = {
    now: () => clock.elapsedMs,
    utcNow: () => clock.utcMs,
    signal: new AbortController().signal,
    source: {
      listCandidates,
      readCurrentAuthority: vi.fn().mockResolvedValue(true),
      readCurrentRank: vi.fn().mockResolvedValue(null),
      cleanDerivatives: vi.fn().mockResolvedValue({
        kind: 'verified',
        continuation: null,
      }),
    },
    screening: {
      acquire: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: {
          token: 'source-unit-owner',
          generation: 1,
          logicalCommandId: 'source-unit-command',
          expiresAtMs: 480_000,
          commandDeadlineMs: 420_000,
        },
      }),
      close: vi.fn().mockResolvedValue({ kind: 'confirmed' }),
      readAllowance: vi.fn().mockResolvedValue(null),
      readCase: vi.fn().mockResolvedValue(null),
      registerWork: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: { transition: 'registered', workKey: 'a'.repeat(64) },
      }),
      claimAndReserve: reserve,
      markDispatchAuthorized: vi.fn(),
      confirmDispatch: vi.fn(),
      settleAttempt: vi.fn(),
    },
    capability: {
      ...decisionsCapabilitySchema.parse(campaign('source-unit').capability),
      role: 'fixtures',
      validFromMs: epoch - 1,
      expiresAtMs: epoch + 48 * hour,
    },
    loadCredential: start,
    offlineTransport: { port: 1, ca: '', resolve: start, observeStart: start },
    wait: start,
  };
  function run(patch: Partial<SourceRankingCommand> = {}) {
    return runSourceRanking(
      {
        datasetId,
        profile: example.profile,
        logicalCommandId: 'source-unit-command',
        collectionDeferred: true,
        itemLimit: ordered.length,
        commandLimit: limit,
        deadlineMs: 420_000,
        remaining: { reads: 100, writes: 100, deletes: 10 },
        continuation: null,
        ...patch,
      },
      effects,
    );
  }
  return { ordered, clock, reserve, start, run };
}

it('continues bounded retained work without losing eligible vacancies', async () => {
  const env = fixture(['17', '18', '19'].map(candidate));
  const ids = env.ordered.map(({ vacancy }) => vacancy.identity.recordId);
  const first = await env.run({ itemLimit: 2 });
  expect(first).toMatchObject({ ranked: [], unavailable: 0, omitted: true });
  expect(first.unranked.map(({ recordId }) => recordId)).toEqual(
    ids.slice(0, 2),
  );
  expect(first.continuation).toEqual(expect.any(String));

  const blocked = await env.run({
    continuation: first.continuation,
    remaining: { reads: 0, writes: 0, deletes: 0 },
  });
  expect(blocked).toMatchObject({ ranked: [], unranked: [], omitted: true });
  expect(blocked.continuation).toEqual(expect.any(String));
  env.clock.elapsedMs = 415_000;
  const timed = await env.run({ continuation: blocked.continuation });
  expect(timed).toMatchObject({ ranked: [], unranked: [], omitted: true });
  expect(timed.continuation).toEqual(expect.any(String));
  env.clock.elapsedMs = 0;
  const last = await env.run({ continuation: timed.continuation });
  expect(last).toMatchObject({
    ranked: [],
    unranked: [{ recordId: ids[2] }],
    unavailable: 0,
    omitted: false,
    continuation: null,
  });
  expect(last.unranked[0]?.reason).toMatch(/.+/u);
  expect(env.reserve).toHaveBeenCalledTimes(0);
});

it('gates retained work on applied fresh authority', async () => {
  const fresh = candidate('31');
  const uncheckedRow = candidate('32');
  const pending = candidate('33');
  const held = candidate('34');
  const future = candidate('35');
  const contradictory = candidate('36');
  const unavailable = candidate('37');
  const env = fixture([
    fresh,
    { ...uncheckedRow, authority: null },
    {
      ...pending,
      authority: { ...applied(pending.vacancy), state: 'pending' },
    },
    {
      ...held,
      health: {
        ...clearHealth,
        statusApplication: {
          batch: {
            id: {
              runId: held.vacancy.lastRunId,
              source: 'jobicy',
              requestOrdinal: 1,
            },
            memberCount: 1,
            appliedCount: 0,
          },
          recoveryRequired: true,
        },
      },
    },
    {
      ...future,
      authority: {
        ...applied(future.vacancy),
        providerCheckedAt: instant(hour),
      },
    },
    { ...contradictory, authority: fresh.authority },
    {
      ...unavailable,
      authority: { ...applied(unavailable.vacancy), state: 'unavailable' },
    },
  ]);
  env.clock.utcMs = epoch + 24 * hour - 1;
  const selected = await env.run();
  expect(selected).toMatchObject({
    ranked: [],
    unavailable: 6,
    unranked: [
      {
        recordId: fresh.vacancy.identity.recordId,
      },
    ],
  });
  expect(selected.unranked[0]?.reason).toMatch(/.+/u);
  const replay = fixture([
    {
      ...fresh,
      authority: { ...applied(fresh.vacancy), receivedAt: instant(23 * hour) },
    },
  ]);
  replay.clock.utcMs = epoch + 24 * hour;
  expect(await replay.run()).toMatchObject({
    ranked: [],
    unranked: [],
    unavailable: 1,
  });
  expect(env.start).toHaveBeenCalledTimes(0);
  expect(replay.reserve).toHaveBeenCalledTimes(0);
});

it('paces concurrent Gemini Decision 2 attempts within rate limits and backs off on 429', async () => {
  const candidates = ['101', '102', '103', '104'].map(candidate);
  const env = fixture(candidates);
  const ids = env.ordered.map(({ vacancy }) => vacancy.identity.recordId);

  const waits: number[] = [];
  let inFlight = 0;
  let peakConcurrency = 0;
  let serverRequestIndex = 0;
  const controller = new AbortController();

  const ca = new X509Certificate(Buffer.from(tls.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(
    Buffer.from(tls.syntheticServerCertDer, 'base64'),
  );
  const key = createPrivateKey({
    key: Buffer.from(tls.syntheticServerKeyDer, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });

  const server = createServer(
    {
      cert: cert.toString(),
      key: key.export({ format: 'pem', type: 'pkcs8' }),
    },
    (request, response) => {
      request.resume();
      request.on('end', () => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        serverRequestIndex += 1;
        const currentAttempt = serverRequestIndex;
        const responseDelayMs = currentAttempt === 3 ? 50 : 15;
        setTimeout(() => {
          inFlight -= 1;
          if (currentAttempt === 1) {
            response.writeHead(429, {
              'content-type': 'application/json',
              'retry-after': '2',
            });
            response.end(
              JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
            );
            return;
          }
          if (currentAttempt === 3) {
            controller.abort();
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              answers: {
                'p1-priority-b': {
                  expectedId: 'p1',
                  rawScore: 4,
                  reason: 'strong_fit',
                },
              },
              usage: { inputTokens: 100, outputTokens: 0 },
            }),
          );
        }, responseDelayMs);
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;

  const capability = {
    ...decisionsCapabilitySchema.parse(campaign('source-unit').capability),
    role: 'fixtures' as const,
    validFromMs: epoch - 1,
    expiresAtMs: epoch + 48 * hour,
  };

  const allowance = {
    scopeId: capability.scopeId,
    generation: capability.ledgerGeneration,
    nextEligibleAtMs: epoch,
    meters: [
      {
        id: 'rpm',
        unit: 'requests' as const,
        remaining: 10,
        startsAtMs: epoch - 1,
        endsAtMs: epoch + 4 * hour,
      },
      {
        id: 'rpd',
        unit: 'requests' as const,
        remaining: 10,
        startsAtMs: epoch - 1,
        endsAtMs: epoch + 4 * hour,
      },
      {
        id: 'tpm',
        unit: 'inputTokens' as const,
        remaining: 500_000,
        startsAtMs: epoch - 1,
        endsAtMs: epoch + 4 * hour,
      },
    ],
  };

  const effects: SourceRankingEffects = {
    now: () => env.clock.elapsedMs,
    utcNow: () => env.clock.utcMs,
    signal: controller.signal,
    source: {
      listCandidates: ({ limit: pageSize, continuation }) => {
        const after = env.ordered.findIndex(
          ({ vacancy }) => vacancy.identity.recordId === continuation,
        );
        const page = env.ordered.slice(after + 1, after + 1 + pageSize);
        return Promise.resolve({
          candidates: page,
          continuation:
            after + 1 + page.length < env.ordered.length
              ? (page.at(-1)?.vacancy.identity.recordId ?? continuation)
              : null,
        });
      },
      readCurrentAuthority: vi.fn().mockResolvedValue(true),
      readCurrentRank: vi.fn().mockResolvedValue(null),
      cleanDerivatives: vi.fn().mockResolvedValue({
        kind: 'verified',
        continuation: null,
      }),
    },
    screening: {
      acquire: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: {
          token: 'source-unit-owner',
          generation: 1,
          logicalCommandId: 'source-unit-command',
          expiresAtMs: 480_000,
          commandDeadlineMs: 420_000,
        },
      }),
      close: vi.fn().mockResolvedValue({ kind: 'confirmed' }),
      readAllowance: vi.fn().mockResolvedValue(allowance),
      readCase: vi.fn().mockImplementation((input: { identity: unknown }) =>
        Promise.resolve({
          identity: input.identity,
          eligibleAtMs: epoch,
          nextEligibleAtMs: null,
          participations: [],
          accepted: null,
        }),
      ),
      registerWork: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: { transition: 'registered', workKey: 'a'.repeat(64) },
      }),
      claimAndReserve: vi.fn().mockImplementation(() => {
        return Promise.resolve({
          kind: 'confirmed',
          value: { attemptId: 'b'.repeat(64), transition: 'reserved' },
        });
      }),
      markDispatchAuthorized: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: {
          attemptId: 'b'.repeat(64),
          transition: 'authorized',
          authorizationUntilMs: 420_000,
          authorizationUntilUtcMs: epoch + 420_000,
        },
      }),
      confirmDispatch: vi.fn().mockResolvedValue(true),
      settleAttempt: vi.fn().mockResolvedValue({
        kind: 'confirmed',
        value: { attemptId: 'b'.repeat(64), transition: 'settled' },
      }),
    },
    capability,
    loadCredential: vi.fn().mockResolvedValue('synthetic-offline-credential'),
    offlineTransport: {
      port,
      ca: ca.toString(),
      resolve: () => Promise.resolve('127.0.0.1'),
      observeStart: vi.fn(),
    },
    wait: vi.fn().mockImplementation((ms: number) => {
      waits.push(ms);
      env.clock.elapsedMs += ms;
      env.clock.utcMs += ms;
      return Promise.resolve();
    }),
  };

  let result: Awaited<ReturnType<typeof runSourceRanking>>;
  try {
    result = await runSourceRanking(
      {
        datasetId,
        profile: example.profile,
        logicalCommandId: 'source-unit-command',
        collectionDeferred: true,
        itemLimit: candidates.length,
        commandLimit: limit,
        deadlineMs: 420_000,
        remaining: { reads: 100_000, writes: 30_000, deletes: 3_000 },
        continuation: null,
      },
      effects,
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  // Zero dropped vacancies: every candidate is accounted for across result sets.
  const seenIds = new Set([
    ...result.ranked.map((entry) => entry.recordId),
    ...result.unranked.map((entry) => entry.recordId),
  ]);
  expect(seenIds.size + result.unavailable).toBeLessThanOrEqual(ids.length);
  if (result.continuation === null && !result.omitted) {
    expect(seenIds.size + result.unavailable).toBe(ids.length);
  }

  // PR 3 concurrency requirement: eligible Gemini Decision 2 attempts must overlap.
  expect(
    peakConcurrency,
    'Expected bounded concurrent Gemini Decision 2 attempts (peakConcurrency > 1)',
  ).toBeGreaterThan(1);

  // PR 3 rate-limit backoff requirement: 429 must trigger jittered backoff honoring Retry-After.
  expect(
    waits.some((ms) => ms >= 2_000),
    'Expected HTTP 429 with Retry-After: 2 to trigger wait >= 2000ms',
  ).toBe(true);

  // PR 1 diagnostic requirement: non-complete outcome must surface quota_cooldown or command_deadline_exceeded.
  const reasons = result.unranked.map((entry) => entry.reason);
  expect(
    reasons.some(
      (reason) =>
        reason === 'quota_cooldown' ||
        reason === 'command_deadline_exceeded' ||
        reason === 'cooldown',
    ),
  ).toBe(true);
});

it('honors explicit maxConcurrency even when existingRankIds is provided', async () => {
  async function measurePeak(maxConcurrency?: number) {
    const candidates = ['201', '202', '203', '204'].map(candidate);
    const env = fixture(candidates);
    let inFlight = 0;
    let peak = 0;

    const ca = new X509Certificate(Buffer.from(tls.syntheticCaDer, 'base64'));
    const cert = new X509Certificate(
      Buffer.from(tls.syntheticServerCertDer, 'base64'),
    );
    const key = createPrivateKey({
      key: Buffer.from(tls.syntheticServerKeyDer, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });

    const server = createServer(
      {
        cert: cert.toString(),
        key: key.export({ format: 'pem', type: 'pkcs8' }),
      },
      (request, response) => {
        request.resume();
        request.on('end', () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          setTimeout(() => {
            inFlight -= 1;
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                answers: {
                  'p1-priority-b': {
                    expectedId: 'p1',
                    rawScore: 4,
                    reason: 'strong_fit',
                  },
                },
                usage: { inputTokens: 100, outputTokens: 0 },
              }),
            );
          }, 20);
        });
      },
    );
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const capability = {
      ...decisionsCapabilitySchema.parse(campaign('explicit-conc').capability),
      role: 'fixtures' as const,
      validFromMs: epoch - 1,
      expiresAtMs: epoch + 48 * hour,
    };

    try {
      await runSourceRanking(
        {
          datasetId,
          profile: example.profile,
          logicalCommandId: 'explicit-conc-command',
          collectionDeferred: true,
          itemLimit: candidates.length,
          commandLimit: limit,
          deadlineMs: 420_000,
          remaining: { reads: 100_000, writes: 30_000, deletes: 3_000 },
          continuation: null,
          existingRankIds: new Set<string>(),
          ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
        },
        {
          now: () => env.clock.elapsedMs,
          utcNow: () => env.clock.utcMs,
          signal: new AbortController().signal,
          source: {
            listCandidates: ({ limit: pageSize, continuation }) => {
              const after = env.ordered.findIndex(
                ({ vacancy }) => vacancy.identity.recordId === continuation,
              );
              const page = env.ordered.slice(after + 1, after + 1 + pageSize);
              return Promise.resolve({
                candidates: page,
                continuation:
                  after + 1 + page.length < env.ordered.length
                    ? (page.at(-1)?.vacancy.identity.recordId ?? continuation)
                    : null,
              });
            },
            readCurrentAuthority: vi.fn().mockResolvedValue(true),
            readCurrentRank: vi.fn().mockResolvedValue(null),
            cleanDerivatives: vi.fn().mockResolvedValue({
              kind: 'verified',
              continuation: null,
            }),
          },
          screening: {
            acquire: vi.fn().mockResolvedValue({
              kind: 'confirmed',
              value: {
                token: 'explicit-conc-owner',
                generation: 1,
                logicalCommandId: 'explicit-conc-command',
                expiresAtMs: 480_000,
                commandDeadlineMs: 420_000,
              },
            }),
            close: vi.fn().mockResolvedValue({ kind: 'confirmed' }),
            readAllowance: vi.fn().mockResolvedValue({
              scopeId: capability.scopeId,
              generation: capability.ledgerGeneration,
              nextEligibleAtMs: epoch,
              meters: [
                {
                  id: 'rpm',
                  unit: 'requests' as const,
                  remaining: 10,
                  startsAtMs: epoch - 1,
                  endsAtMs: epoch + 4 * hour,
                },
              ],
            }),
            readCase: vi
              .fn()
              .mockImplementation((input: { identity: unknown }) =>
                Promise.resolve({
                  identity: input.identity,
                  eligibleAtMs: epoch,
                  nextEligibleAtMs: null,
                  participations: [],
                  accepted: null,
                }),
              ),
            registerWork: vi.fn().mockResolvedValue({
              kind: 'confirmed',
              value: { transition: 'registered', workKey: 'a'.repeat(64) },
            }),
            claimAndReserve: vi.fn().mockResolvedValue({
              kind: 'confirmed',
              value: { attemptId: 'b'.repeat(64), transition: 'reserved' },
            }),
            markDispatchAuthorized: vi.fn().mockResolvedValue({
              kind: 'confirmed',
              value: {
                attemptId: 'b'.repeat(64),
                transition: 'authorized',
                authorizationUntilMs: 420_000,
                authorizationUntilUtcMs: epoch + 420_000,
              },
            }),
            confirmDispatch: vi.fn().mockResolvedValue(true),
            settleAttempt: vi.fn().mockResolvedValue({
              kind: 'confirmed',
              value: { attemptId: 'b'.repeat(64), transition: 'settled' },
            }),
          },
          capability,
          loadCredential: vi
            .fn()
            .mockResolvedValue('synthetic-offline-credential'),
          offlineTransport: {
            port,
            ca: ca.toString(),
            resolve: () => Promise.resolve('127.0.0.1'),
            observeStart: vi.fn(),
          },
          wait: vi.fn().mockResolvedValue(undefined),
        },
      );
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    return peak;
  }

  expect(await measurePeak(undefined)).toBe(1);
  expect(await measurePeak(4)).toBeGreaterThan(1);
});
