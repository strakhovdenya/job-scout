import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  rankingDecisionsInputLimit,
  type RankingDecisionsMeterBinding,
} from '@job-scout/core';
import type {
  DirectRankRecord,
  DirectRankStore,
  SourceRankingCandidate,
} from '@job-scout/firestore';
import { describe, expect, it } from 'vitest';
import { runDirectRanking } from './direct-ranking.ts';
import {
  campaign,
  datasetId,
  example,
  reply,
} from './test-fixtures/ranking-decisions/campaign.ts';
import tls from './test-fixtures/ranking-decisions/synthetic-tls.json' with { type: 'json' };
import {
  applied,
  clearHealth,
  epoch,
  unchecked,
} from './test-fixtures/source-ranking/records.ts';

function makeCandidate(externalId: string): SourceRankingCandidate {
  const vacancy = unchecked(externalId);
  return { vacancy, health: clearHealth, authority: applied(vacancy) };
}

function createMemoryDirectStore(): {
  store: DirectRankStore;
  ranks: Map<string, DirectRankRecord>;
  locks: Map<string, string>;
  usage: { requests: number; tokens: number };
} {
  const ranks = new Map<string, DirectRankRecord>();
  const locks = new Map<string, string>();
  const usage = { requests: 0, tokens: 0 };

  const store: DirectRankStore = {
    acquireJobLock({ scopeId, ownerToken }) {
      const existing = locks.get(scopeId);
      if (existing && existing !== ownerToken) {
        return Promise.resolve(false);
      }
      locks.set(scopeId, ownerToken);
      return Promise.resolve(true);
    },
    releaseJobLock({ scopeId, ownerToken }) {
      if (locks.get(scopeId) === ownerToken) {
        locks.delete(scopeId);
      }
      return Promise.resolve();
    },
    readRank({ datasetId: ds, recordId }) {
      return Promise.resolve(ranks.get(ds + ':' + recordId) ?? null);
    },
    saveRank(record) {
      ranks.set(record.datasetId + ':' + record.recordId, record);
      return Promise.resolve();
    },
    readDailyUsage() {
      return Promise.resolve({ ...usage });
    },
    recordDailyUsage({ requests, tokens }) {
      usage.requests += requests;
      usage.tokens += tokens;
      return Promise.resolve({ ...usage });
    },
  };

  return { store, ranks, locks, usage };
}

const fixtureCapability = campaign('direct-test').capability;
const meterBinding: RankingDecisionsMeterBinding =
  fixtureCapability.meterBinding;

const modelProfile = {
  model: meterBinding.model,
  maxInputTokens: rankingDecisionsInputLimit,
  maxCompletionTokens: 0 as const,
};

async function withMockHttps(
  handler: (
    attemptIndex: number,
    respond: (
      status: number,
      headers: Record<string, string>,
      body: string,
    ) => void,
  ) => void,
  run: (port: number, ca: string) => Promise<void>,
) {
  const ca = new X509Certificate(Buffer.from(tls.syntheticCaDer, 'base64'));
  const cert = new X509Certificate(
    Buffer.from(tls.syntheticServerCertDer, 'base64'),
  );
  const key = createPrivateKey({
    key: Buffer.from(tls.syntheticServerKeyDer, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  let requestIndex = 0;
  const server = createServer(
    {
      cert: cert.toString(),
      key: key.export({ format: 'pem', type: 'pkcs8' }).toString(),
    },
    (req, res) => {
      req.resume();
      req.once('end', () => {
        const idx = ++requestIndex;
        handler(idx, (status, headers, body) => {
          res.writeHead(status, {
            'content-type': 'application/json',
            ...headers,
          });
          res.end(body);
        });
      });
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port, ca.toString());
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

describe('runDirectRanking', () => {
  it('waits out a 35s 429 cooldown, retries the same vacancy, saves directly, and reuses on replay', async () => {
    const candidates = ['301', '302'].map(makeCandidate);
    const memory = createMemoryDirectStore();
    const clock = { elapsedMs: 0, utcMs: epoch };
    const waits: number[] = [];
    let calls = 0;

    await withMockHttps(
      (attemptIndex, respond) => {
        calls += 1;
        if (attemptIndex === 1) {
          respond(
            429,
            { 'retry-after': '35' },
            JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }),
          );
          return;
        }
        respond(200, {}, reply());
      },
      async (port, ca) => {
        const effects = {
          store: memory.store,
          now: () => clock.elapsedMs,
          utcNow: () => clock.utcMs,
          signal: new AbortController().signal,
          wait: (ms: number) => {
            waits.push(ms);
            clock.elapsedMs += ms;
            clock.utcMs += ms;
            return Promise.resolve();
          },
          loadCredential: () => Promise.resolve('synthetic-test-key'),
          offlineTransport: {
            port,
            ca,
            resolve: () => Promise.resolve('127.0.0.1'),
            observeStart: () => undefined,
          },
        };

        const first = await runDirectRanking(
          {
            datasetId,
            scopeId: 'direct-test',
            profile: example.profile,
            candidates,
            meterBinding,
            modelProfile,
            dailyRequestLimit: 2,
            deadlineMs: 600_000,
            runtimeSettings: {
              maxConcurrency: 2,
              rpm: 10,
              maxCooldownWaitMs: 65_000,
            },
          },
          effects,
        );

        expect(first.locked).toBe(false);
        expect(first.ranked).toHaveLength(2);
        expect(first.unranked).toEqual([]);
        expect(waits.some((ms) => ms >= 35_000)).toBe(true);
        expect(calls).toBe(3);
        expect(memory.ranks.size).toBe(2);
        expect(memory.locks.size).toBe(0);

        const replay = await runDirectRanking(
          {
            datasetId,
            scopeId: 'direct-test',
            profile: example.profile,
            candidates,
            meterBinding,
            modelProfile,
            dailyRequestLimit: 2,
            deadlineMs: 600_000,
          },
          effects,
        );

        expect(replay.ranked).toHaveLength(2);
        expect(replay.ranked.every((entry) => entry.reused)).toBe(true);
        expect(calls).toBe(3);
      },
    );
  });

  it('returns locked=true when another run already holds the job lock', async () => {
    const memory = createMemoryDirectStore();
    memory.locks.set('direct-locked', 'other-worker');

    const result = await runDirectRanking(
      {
        datasetId,
        scopeId: 'direct-locked',
        profile: example.profile,
        candidates: [makeCandidate('303')],
        meterBinding,
        modelProfile,
        dailyRequestLimit: 100,
        deadlineMs: 60_000,
      },
      {
        store: memory.store,
        now: () => 0,
        utcNow: () => epoch,
        signal: new AbortController().signal,
        wait: () => Promise.resolve(),
        loadCredential: () => Promise.resolve('test-key'),
        offlineTransport: {
          port: 1,
          ca: '',
          resolve: () => Promise.resolve('127.0.0.1'),
          observeStart: () => undefined,
        },
      },
    );

    expect(result).toEqual({
      locked: true,
      ranked: [],
      unranked: [],
      unavailable: 0,
      interrupted: false,
    });
    expect(memory.locks.get('direct-locked')).toBe('other-worker');
  });
});
