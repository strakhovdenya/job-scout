import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import type { WorkerRunSummary } from '@job-scout/core';
import type {
  DirectRankRecord,
  DirectRankStore,
  SourceRankingCandidate,
} from '@job-scout/firestore';
import { describe, expect, it } from 'vitest';
import {
  fixturePolicy,
  fixtureSettings,
} from './ingestion/test-fixtures/jobicy-feed/settings.ts';
import { createJsonLogger } from './logger.ts';
import {
  datasetId as fixtureDatasetId,
  example,
} from './screening/test-fixtures/ranking-decisions/campaign.ts';
import tls from './screening/test-fixtures/ranking-decisions/synthetic-tls.json' with { type: 'json' };
import {
  applied,
  clearHealth,
  epoch,
  unchecked,
} from './screening/test-fixtures/source-ranking/records.ts';
import { runWorker } from './worker.ts';

interface DecisionsScenario {
  readonly score: number;
  readonly probabilities: Record<string, number>;
  readonly technical: 'direct' | 'transfer' | 'unrelated' | 'uncertain';
  readonly eligibility: 'conflict' | 'uncertain' | 'no_conflict';
  readonly reason:
    | 'direct_alignment'
    | 'adjacent_transfer'
    | 'experience_gap'
    | 'eligibility_unknown'
    | 'hard_conflict'
    | 'outside_scope'
    | 'other';
}

const APPLY_AT_68_4: DecisionsScenario = {
  score: 3.42, // 3.42 * 20 = 68.4 (below the old >= 80 threshold)
  probabilities: { '0': 0, '1': 0, '2': 0, '3': 0.58, '4': 0.42, '5': 0 },
  technical: 'direct',
  eligibility: 'no_conflict',
  reason: 'direct_alignment',
};

const SKIP_AT_58_0: DecisionsScenario = {
  score: 2.9, // 2.9 * 20 = 58.0 (above the old >= 40 threshold)
  probabilities: { '0': 0, '1': 0, '2': 0.1, '3': 0.9, '4': 0, '5': 0 },
  technical: 'unrelated',
  eligibility: 'no_conflict',
  reason: 'outside_scope',
};

const MAYBE_AT_74_9: DecisionsScenario = {
  score: 3.74609375, // 3.74609375 * 20 = 74.921875
  probabilities: {
    '0': 0,
    '1': 0,
    '2': 0,
    '3': 0.25390625,
    '4': 0.74609375,
    '5': 0,
  },
  technical: 'direct',
  eligibility: 'uncertain',
  reason: 'experience_gap',
};

const prodEnv = {
  JOBSCOUT_ENV: 'production',
  JOBSCOUT_PROVIDER_MODE: 'live_integration',
  GOOGLE_CLOUD_PROJECT: 'job-scout-prod-eu',
  JOBSCOUT_AI_MAX_REQUESTS_PER_RUN: '10',
  JOBSCOUT_AI_MAX_TOKENS_PER_RUN: '100000',
  GEMINI_API_KEY: 'sk-synthetic-verdict-counts-key',
  CLOUD_RUN_EXECUTION: 'worker-exec-verdicts',
  CLOUD_RUN_TASK_INDEX: '0',
  JOBSCOUT_MAX_CONCURRENCY: '1',
};

const workerConfig = {
  schemaVersion: 1 as const,
  datasetId: fixtureDatasetId,
  scopeId: 'prod-eu-verdicts',
  profile: example.profile,
  sources: {
    jobicy: {
      enabled: true,
      settings: fixtureSettings,
      policy: fixturePolicy,
    },
  },
};

function captureSilentLogger() {
  return createJsonLogger(
    () => undefined,
    () => new Date('2026-01-01T00:00:00.000Z'),
    { service: 'worker' },
  );
}

function makeCandidate(
  externalId: string,
  title: string,
  description: string,
): SourceRankingCandidate {
  const base = unchecked(externalId);
  const vacancy = {
    ...base,
    identity: {
      ...base.identity,
      source: 'jobicy' as const,
    },
    content: {
      ...base.content,
      title,
      employerName: 'Acme Corp',
      description: {
        coverage: 'full_as_supplied' as const,
        format: 'text' as const,
        original: description,
        text: description,
      },
    },
  };
  return {
    vacancy,
    health: { ...clearHealth, source: 'jobicy' as const },
    authority: applied(vacancy),
  };
}

function buildChoiceDistribution(
  criteria: Record<string, string>,
  selected: string,
): Record<string, number> {
  return Object.fromEntries(
    Object.keys(criteria).map((key) => [key, key === selected ? 1 : 0]),
  );
}

function buildDecisionsReply(
  requestBody: string,
  scenario: DecisionsScenario,
): string {
  const parsed = JSON.parse(requestBody) as {
    questions: {
      'p1-priority-b': { criteria: string[] };
      'p1-technical': { criteria: Record<string, string> };
      'p1-eligibility': { criteria: Record<string, string> };
      'p1-reason': { criteria: Record<string, string> };
      'p1-evidence': { criteria: Record<string, string> };
    };
  };
  const { questions } = parsed;
  const legend = Object.fromEntries(
    questions['p1-priority-b'].criteria.entries(),
  );

  return JSON.stringify({
    answers: {
      'p1-priority-b': {
        type: 'score',
        score: scenario.score,
        confidence: 0.9,
        legend,
        probabilities: scenario.probabilities,
      },
      'p1-technical': {
        type: 'choice',
        choice: scenario.technical,
        confidence: 0.9,
        probabilities: buildChoiceDistribution(
          questions['p1-technical'].criteria,
          scenario.technical,
        ),
      },
      'p1-eligibility': {
        type: 'choice',
        choice: scenario.eligibility,
        confidence: 0.9,
        probabilities: buildChoiceDistribution(
          questions['p1-eligibility'].criteria,
          scenario.eligibility,
        ),
      },
      'p1-reason': {
        type: 'choice',
        choice: scenario.reason,
        confidence: 0.9,
        probabilities: buildChoiceDistribution(
          questions['p1-reason'].criteria,
          scenario.reason,
        ),
      },
      'p1-evidence': {
        type: 'choice',
        choice: 'insufficient',
        confidence: 1,
        probabilities: buildChoiceDistribution(
          questions['p1-evidence'].criteria,
          'insufficient',
        ),
      },
    },
    usage: {
      total_input_tokens: 800,
      total_output_tokens: 0,
      total_tokens: 800,
    },
  });
}

function createMemoryDirectStore(): {
  store: DirectRankStore;
  ranks: Map<string, DirectRankRecord>;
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
    readRank({ datasetId, recordId }) {
      return Promise.resolve(ranks.get(`${datasetId}:${recordId}`) ?? null);
    },
    saveRank(record) {
      ranks.set(`${record.datasetId}:${record.recordId}`, record);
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

  return { store, ranks };
}

async function withMockDecisionsServer(
  chooseScenario: (requestBody: string) => DecisionsScenario,
  run: (ctx: {
    port: number;
    caPem: string;
    getRequestCount: () => number;
  }) => Promise<void>,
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
  let requestCount = 0;

  const server = createServer(
    {
      cert: cert.toString(),
      key: key.export({ format: 'pem', type: 'pkcs8' }).toString(),
    },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.once('end', () => {
        requestCount += 1;
        const body = Buffer.concat(chunks).toString('utf8');
        const reply = buildDecisionsReply(body, chooseScenario(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(reply);
      });
    },
  );

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address for mock decisions server');
  }
  try {
    await run({
      port: address.port,
      caPem: ca.toString(),
      getRequestCount: () => requestCount,
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

async function runPipelineOnce(params: {
  runId: string;
  candidates: readonly SourceRankingCandidate[];
  store: DirectRankStore;
  port: number;
  caPem: string;
}): Promise<{ exitCode: number; summary: WorkerRunSummary }> {
  const summaries: WorkerRunSummary[] = [];
  const exitCode = await runWorker({
    env: prodEnv,
    logger: captureSilentLogger(),
    signal: new AbortController().signal,
    now: () => 0,
    utcNow: () => epoch,
    wait: () => Promise.resolve(),
    createRunId: () => params.runId,
    checkDatabase: () => Promise.resolve(),
    production: {
      readWorkerJobConfig: () => Promise.resolve(workerConfig),
      runSourceIngestion: () =>
        Promise.resolve({
          kind: 'completed' as const,
          exitCode: 0 as const,
          fetchedCount: params.candidates.length,
        }),
      listActiveDatasetCandidates: () => Promise.resolve(params.candidates),
      directRankStore: params.store,
      liveTransport: {
        endpoint: `https://127.0.0.1:${String(params.port)}/v1beta/decisions`,
        caPem: params.caPem,
        lookup: () =>
          Promise.resolve([{ address: '127.0.0.1', family: 4 as const }]),
      },
      saveWorkerRunSummary: (summary) => {
        summaries.push(summary);
        return Promise.resolve();
      },
      terminate: () => Promise.resolve(),
    },
  });

  const summary = summaries[0];
  if (summary === undefined) {
    throw new Error('Expected worker run summary to be saved');
  }
  return { exitCode, summary };
}

describe('workerRuns.verdictCounts (Issue #75)', () => {
  it('counts priority 68.4 with model verdict apply as apply (not maybe)', async () => {
    const candidate = makeCandidate(
      '7501',
      'Senior Backend Engineer',
      'Build Node.js APIs with TypeScript. VERDICT_MARKER_APPLY',
    );
    const memory = createMemoryDirectStore();

    await withMockDecisionsServer(
      () => APPLY_AT_68_4,
      async ({ port, caPem }) => {
        const { exitCode, summary } = await runPipelineOnce({
          runId: '75000000-0000-4000-8000-000000000001',
          candidates: [candidate],
          store: memory.store,
          port,
          caPem,
        });

        expect(exitCode).toBe(0);
        expect(summary.rankedCount).toBe(1);
        expect(summary.reusedCount).toBe(0);
        expect(summary.verdictCounts).toEqual({
          apply: 1,
          maybe: 0,
          skip: 0,
        });
      },
    );
  });

  it('counts priority 58.0 with model verdict skip as skip (not maybe)', async () => {
    const candidate = makeCandidate(
      '7502',
      'Account Executive',
      'Outbound enterprise software sales. VERDICT_MARKER_SKIP',
    );
    const memory = createMemoryDirectStore();

    await withMockDecisionsServer(
      () => SKIP_AT_58_0,
      async ({ port, caPem }) => {
        const { exitCode, summary } = await runPipelineOnce({
          runId: '75000000-0000-4000-8000-000000000002',
          candidates: [candidate],
          store: memory.store,
          port,
          caPem,
        });

        expect(exitCode).toBe(0);
        expect(summary.rankedCount).toBe(1);
        expect(summary.reusedCount).toBe(0);
        expect(summary.verdictCounts).toEqual({
          apply: 0,
          maybe: 0,
          skip: 1,
        });
      },
    );
  });

  it('preserves stored model verdicts in verdictCounts when entries are reused', async () => {
    const applyCandidate = makeCandidate(
      '7503',
      'Backend Engineer',
      'Build distributed APIs. VERDICT_MARKER_APPLY',
    );
    const maybeCandidate = makeCandidate(
      '7504',
      'Platform Engineer',
      'Maintain cloud services. VERDICT_MARKER_MAYBE',
    );
    const skipCandidate = makeCandidate(
      '7505',
      'Office Coordinator',
      'Manage reception desk. VERDICT_MARKER_SKIP',
    );
    const candidates = [applyCandidate, maybeCandidate, skipCandidate];
    const memory = createMemoryDirectStore();

    await withMockDecisionsServer(
      (requestBody) => {
        if (requestBody.includes('VERDICT_MARKER_APPLY')) {
          return APPLY_AT_68_4;
        }
        if (requestBody.includes('VERDICT_MARKER_SKIP')) {
          return SKIP_AT_58_0;
        }
        return MAYBE_AT_74_9;
      },
      async ({ port, caPem, getRequestCount }) => {
        const firstRun = await runPipelineOnce({
          runId: '75000000-0000-4000-8000-000000000003',
          candidates,
          store: memory.store,
          port,
          caPem,
        });

        expect(firstRun.exitCode).toBe(0);
        expect(firstRun.summary.rankedCount).toBe(3);
        expect(firstRun.summary.reusedCount).toBe(0);
        expect(getRequestCount()).toBe(3);
        expect(firstRun.summary.verdictCounts).toEqual({
          apply: 1,
          maybe: 1,
          skip: 1,
        });

        const replayRun = await runPipelineOnce({
          runId: '75000000-0000-4000-8000-000000000004',
          candidates,
          store: memory.store,
          port,
          caPem,
        });

        expect(replayRun.exitCode).toBe(0);
        expect(replayRun.summary.rankedCount).toBe(0);
        expect(replayRun.summary.reusedCount).toBe(3);
        expect(getRequestCount()).toBe(3);
        expect(replayRun.summary.verdictCounts).toEqual({
          apply: 1,
          maybe: 1,
          skip: 1,
        });
      },
    );
  });
});
