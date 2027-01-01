import { createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import {
  deriveRecordId,
  loadRuntimeConfig,
  type SourcePolicy,
  type WorkerRunSummary,
} from '@job-scout/core';
import type {
  DirectRankRecord,
  DirectRankStore,
  SourceRankingCandidate,
} from '@job-scout/firestore';
import { describe, expect, it, vi } from 'vitest';
import { resolveSourceSettings, type SettingsFor } from './ingestion/config.ts';
import { createHttpAttempt, type HttpsDispatch } from './ingestion/http.ts';
import {
  ashbyTestPolicy,
  ashbyTestSettings,
} from './ingestion/test-fixtures/ashby-feed/settings.ts';
import {
  greenhouseTestPolicy,
  greenhouseTestSettings,
} from './ingestion/test-fixtures/greenhouse-feed/settings.ts';
import { himalayasTestSettings } from './ingestion/test-fixtures/himalayas-feed/settings.ts';
import {
  applyPrefilterForEffectiveSource,
  getSourceStrategy,
  isAllowedForEffectiveSource,
  SOURCE_ORDER,
  SOURCE_STRATEGIES,
} from './ingestion/sources/registry.ts';
import {
  fixturePolicy,
  fixtureSettings,
} from './ingestion/test-fixtures/jobicy-feed/settings.ts';
import { createJsonLogger } from './logger.ts';
import {
  isAllowedTarget,
  type ProductionSourceIngestionInput,
} from './production-pipeline.ts';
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

describe('Greenhouse production pipeline wiring (Issue #82)', () => {
  it('enforces Greenhouse SSRF allowlist and ingests enabled Greenhouse boards offline', async () => {
    const prodConfig = loadRuntimeConfig(prodEnv);
    const resolvedGreenhouse = resolveSourceSettings({
      runtime: prodConfig,
      source: 'greenhouse',
      settings: greenhouseTestSettings,
      now: '2026-12-30T10:00:00.000Z',
    });
    expect(resolvedGreenhouse.kind).toBe('fixture_ready');
    if (resolvedGreenhouse.kind !== 'fixture_ready') {
      return;
    }

    expect(
      isAllowedTarget(resolvedGreenhouse, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      }),
    ).toBe(true);
    expect(
      isAllowedTarget(resolvedGreenhouse, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/example-platform/departments',
        ),
      }),
    ).toBe(true);

    const disallowedTargets = [
      {
        label: 'unconfigured board token',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/unconfigured-board/departments',
        ),
      },
      {
        label: 'regional EU host outside allowlist',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.eu.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      },
      {
        label: 'unrelated host',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL('https://evil.example/v1/boards/acmecloud/departments'),
      },
      {
        label: 'superseded board jobs listing subpath',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs',
        ),
      },
      {
        label: 'status phase disallowed for greenhouse',
        source: 'greenhouse' as const,
        phase: 'status' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      },
    ];
    for (const target of disallowedTargets) {
      expect(isAllowedTarget(resolvedGreenhouse, target), target.label).toBe(
        false,
      );
    }

    const dispatch = vi.fn<HttpsDispatch>().mockResolvedValue({
      status: 302,
      retryAfter: [],
      contentType: [],
      contentEncoding: [],
      contentLength: [],
      body: {
        read: () => Promise.resolve(null),
        isExhausted: () => true,
        close: () => undefined,
      },
    });
    const attempt = createHttpAttempt({
      now: () => '2026-12-30T10:00:00.000Z',
      elapsedMs: () => 0,
      lookup: () => Promise.resolve(['8.8.8.8']),
      dispatch,
      isAllowedTarget: (target) => isAllowedTarget(resolvedGreenhouse, target),
      scheduleTimeout: () => () => undefined,
    });

    const blockedResult = await attempt({
      request: {
        source: 'greenhouse',
        phase: 'feed',
        url: 'https://boards-api.greenhouse.io/v1/boards/unconfigured-board/jobs?content=true',
      },
      attemptId: {
        runId: '82000000-0000-4000-8000-000000000001',
        source: 'greenhouse',
        phase: 'feed',
        requestOrdinal: 0,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(blockedResult.kind).toBe('not_dispatched');
    if (blockedResult.kind === 'not_dispatched') {
      expect(blockedResult.reason).toBe('invalid_target');
    }
    expect(dispatch).not.toHaveBeenCalled();

    const redirectResult = await attempt({
      request: {
        source: 'greenhouse',
        phase: 'feed',
        url: 'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
      },
      attemptId: {
        runId: '82000000-0000-4000-8000-000000000001',
        source: 'greenhouse',
        phase: 'feed',
        requestOrdinal: 1,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(redirectResult.kind).toBe('failed');
    if (redirectResult.kind === 'failed') {
      expect(redirectResult.reason).toBe('redirect');
    }
    expect(dispatch).toHaveBeenCalledTimes(1);

    const greenhouseExternalId = 'acmecloud:8201';
    const baseVacancy = unchecked('8201');
    const greenhouseVacancy = {
      ...baseVacancy,
      identity: {
        source: 'greenhouse' as const,
        externalId: greenhouseExternalId,
        recordId: deriveRecordId('greenhouse', greenhouseExternalId),
      },
      content: {
        ...baseVacancy.content,
        title: 'Senior Backend Engineer (TypeScript)',
        employerName: 'Acme Cloud GmbH',
        sourceEmployerKey: 'acmecloud',
        description: {
          coverage: 'full_as_supplied' as const,
          format: 'text' as const,
          original: 'Build Node.js and TypeScript services.',
          text: 'Build Node.js and TypeScript services.',
        },
        application: {
          destination: {
            kind: 'employer_ats' as const,
            url: 'https://boards.greenhouse.io/acmecloud/jobs/8201',
          },
          applicationEmail: null,
          generalContactEmail: null,
        },
      },
    };
    const greenhouseCandidate: SourceRankingCandidate = {
      vacancy: greenhouseVacancy,
      health: { ...clearHealth, source: 'greenhouse' as const },
      authority: applied(greenhouseVacancy),
    };

    const greenhouseWorkerConfig = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-greenhouse',
      profile: example.profile,
      sources: {
        greenhouse: {
          enabled: true,
          settings: greenhouseTestSettings,
          policy: greenhouseTestPolicy,
        },
      },
    };
    const memory = createMemoryDirectStore();
    const ingestionInputs: ProductionSourceIngestionInput[] = [];
    const summaries: WorkerRunSummary[] = [];

    await withMockDecisionsServer(
      () => APPLY_AT_68_4,
      async ({ port, caPem }) => {
        const exitCode = await runWorker({
          env: prodEnv,
          logger: captureSilentLogger(),
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '82000000-0000-4000-8000-000000000001',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(greenhouseWorkerConfig),
            runSourceIngestion: (ingestionInput) => {
              ingestionInputs.push(ingestionInput);
              return Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 1,
              });
            },
            listActiveDatasetCandidates: () =>
              Promise.resolve([greenhouseCandidate]),
            directRankStore: memory.store,
            liveTransport: {
              endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
              caPem,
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

        expect(exitCode).toBe(0);
        expect(ingestionInputs).toHaveLength(1);
        expect(ingestionInputs[0]?.source).toBe('greenhouse');
        expect(ingestionInputs[0]?.settings.source).toBe('greenhouse');
        expect(summaries).toHaveLength(1);
        expect(summaries[0]?.sources).toStrictEqual(['greenhouse']);
        expect(summaries[0]?.rankedCount).toBe(1);
        expect(summaries[0]?.verdictCounts).toStrictEqual({
          apply: 1,
          maybe: 0,
          skip: 0,
        });
      },
    );
  });

  it('prefilters out-of-scope candidates before direct ranking and records prefilteredCount', async () => {
    const kept = makeCandidate(
      '9101',
      'Senior TypeScript Engineer',
      'Build Node.js backend APIs in Germany.',
    );
    const excludedPrincipal = makeCandidate(
      '9102',
      'Principal Software Engineer',
      'Company-wide architecture leadership.',
    );
    const excludedRf = makeCandidate(
      '9103',
      'Lead RF Test & Integration Engineer',
      'RF hardware testing.',
    );

    const configWithPrefilter = {
      ...workerConfig,
      prefilter: {
        titleExcludeKeywords: ['principal', 'architect', 'rf'],
      },
    };
    const memory = createMemoryDirectStore();
    const summaries: WorkerRunSummary[] = [];
    let aiCallCount = 0;

    await withMockDecisionsServer(
      () => {
        aiCallCount += 1;
        return APPLY_AT_68_4;
      },
      async ({ port, caPem }) => {
        const exitCode = await runWorker({
          env: prodEnv,
          logger: captureSilentLogger(),
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '91000000-0000-4000-8000-000000000001',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(configWithPrefilter),
            runSourceIngestion: () =>
              Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 3,
              }),
            listActiveDatasetCandidates: () =>
              Promise.resolve([kept, excludedPrincipal, excludedRf]),
            directRankStore: memory.store,
            liveTransport: {
              endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
              caPem,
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

        expect(exitCode).toBe(0);
        expect(aiCallCount).toBe(1);
        expect(summaries).toHaveLength(1);
        expect(summaries[0]?.deduplicatedCount).toBe(3);
        expect(
          (summaries[0] as unknown as Record<string, unknown>).prefilteredCount,
        ).toBe(2);
        expect(summaries[0]?.rankedCount).toBe(1);
      },
    );
  });

  it('allows configured Greenhouse job detail URLs and rejects invalid detail paths', async () => {
    const prodConfig = loadRuntimeConfig(prodEnv);
    const resolvedGreenhouse = resolveSourceSettings({
      runtime: prodConfig,
      source: 'greenhouse',
      settings: greenhouseTestSettings,
      now: '2026-12-30T10:00:00.000Z',
    });
    expect(resolvedGreenhouse.kind).toBe('fixture_ready');
    if (resolvedGreenhouse.kind !== 'fixture_ready') {
      return;
    }

    const allowedTargets = [
      {
        label: 'configured board departments index',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      },
      {
        label: 'configured board numeric job detail',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042',
        ),
      },
      {
        label: 'second configured board large numeric job detail',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/example-platform/jobs/9876543210',
        ),
      },
    ];
    for (const target of allowedTargets) {
      expect(
        isAllowedTarget(resolvedGreenhouse, {
          source: 'greenhouse',
          phase: 'feed',
          url: target.url,
        }),
        target.label,
      ).toBe(true);
    }

    const disallowedTargets = [
      {
        label: 'unconfigured board token detail URL',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/unconfigured-board/jobs/10042',
        ),
      },
      {
        label: 'non-numeric job ID',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/abc123',
        ),
      },
      {
        label: 'zero job ID',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/0',
        ),
      },
      {
        label: 'leading-zero job ID',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/010042',
        ),
      },
      {
        label: 'oversized numeric job ID',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/12345678901234567890',
        ),
      },
      {
        label: 'extra path segment after numeric job ID',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042/questions',
        ),
      },
      {
        label: 'encoded path traversal in detail path',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/..%2F..%2Funconfigured%2Fjobs%2F10042',
        ),
      },
      {
        label: 'dot-dot traversal into unconfigured board',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/../../unconfigured/jobs/10042',
        ),
      },
      {
        label: 'regional EU host detail URL',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://boards-api.eu.greenhouse.io/v1/boards/acmecloud/jobs/10042',
        ),
      },
      {
        label: 'unrelated host detail URL',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL('https://evil.example/v1/boards/acmecloud/jobs/10042'),
      },
      {
        label: 'non-HTTPS scheme detail URL',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'http://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042',
        ),
      },
      {
        label: 'status phase disallowed for detail URL',
        source: 'greenhouse' as const,
        phase: 'status' as const,
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042',
        ),
      },
    ];
    for (const target of disallowedTargets) {
      expect(isAllowedTarget(resolvedGreenhouse, target), target.label).toBe(
        false,
      );
    }

    const dispatch = vi.fn<HttpsDispatch>().mockResolvedValue({
      status: 302,
      retryAfter: [],
      contentType: [],
      contentEncoding: [],
      contentLength: [],
      body: {
        read: () => Promise.resolve(null),
        isExhausted: () => true,
        close: () => undefined,
      },
    });
    const attempt = createHttpAttempt({
      now: () => '2026-12-30T10:00:00.000Z',
      elapsedMs: () => 0,
      lookup: () => Promise.resolve(['8.8.8.8']),
      dispatch,
      isAllowedTarget: (target) => isAllowedTarget(resolvedGreenhouse, target),
      scheduleTimeout: () => () => undefined,
    });

    const invalidDetailResult = await attempt({
      request: {
        source: 'greenhouse',
        phase: 'feed',
        url: 'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/not-numeric',
      },
      attemptId: {
        runId: '92000000-0000-4000-8000-000000000001',
        source: 'greenhouse',
        phase: 'feed',
        requestOrdinal: 0,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(invalidDetailResult.kind).toBe('not_dispatched');
    if (invalidDetailResult.kind === 'not_dispatched') {
      expect(invalidDetailResult.reason).toBe('invalid_target');
    }
    expect(dispatch).not.toHaveBeenCalled();

    const redirectDetailResult = await attempt({
      request: {
        source: 'greenhouse',
        phase: 'feed',
        url: 'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042',
      },
      attemptId: {
        runId: '92000000-0000-4000-8000-000000000001',
        source: 'greenhouse',
        phase: 'feed',
        requestOrdinal: 1,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(redirectDetailResult.kind).toBe('failed');
    if (redirectDetailResult.kind === 'failed') {
      expect(redirectDetailResult.reason).toBe('redirect');
    }
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('merges workerConfig.prefilter into Greenhouse index filters and enforces departments and detail SSRF paths', async () => {
    const prodConfig = loadRuntimeConfig(prodEnv);
    const resolvedGreenhouse = resolveSourceSettings({
      runtime: prodConfig,
      source: 'greenhouse',
      settings: greenhouseTestSettings,
      now: '2026-12-30T10:00:00.000Z',
    });
    expect(resolvedGreenhouse.kind).toBe('fixture_ready');
    if (resolvedGreenhouse.kind !== 'fixture_ready') {
      return;
    }

    // Tightened SSRF allowlist: /departments and /jobs/<numericId> only
    expect(
      isAllowedTarget(resolvedGreenhouse, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments',
        ),
      }),
    ).toBe(true);
    expect(
      isAllowedTarget(resolvedGreenhouse, {
        source: 'greenhouse',
        phase: 'feed',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs/10042',
        ),
      }),
    ).toBe(true);

    for (const disallowed of [
      {
        label: 'superseded /jobs listing',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs',
        ),
      },
      {
        label: 'superseded /jobs?content=true listing',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/jobs?content=true',
        ),
      },
      {
        label: 'extra segment after /departments',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/acmecloud/departments/10',
        ),
      },
      {
        label: 'unconfigured board /departments',
        url: new URL(
          'https://boards-api.greenhouse.io/v1/boards/other-board/departments',
        ),
      },
    ]) {
      expect(
        isAllowedTarget(resolvedGreenhouse, {
          source: 'greenhouse',
          phase: 'feed',
          url: disallowed.url,
        }),
        disallowed.label,
      ).toBe(false);
    }

    // Prefilter inheritance into Greenhouse effective index filters
    const greenhouseConfigWithPrefilter = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-greenhouse-prefilter',
      profile: example.profile,
      prefilter: {
        titleIncludeKeywords: ['engineer', 'developer'],
        titleExcludeKeywords: ['principal', 'rf'],
        locationIncludeKeywords: ['germany', 'remote'],
      },
      sources: {
        jobicy: {
          enabled: true,
          settings: fixtureSettings,
          policy: fixturePolicy,
        },
        greenhouse: {
          enabled: true,
          settings: {
            ...greenhouseTestSettings,
            filters: {
              boards: ['acmecloud', 'example-platform'],
              departmentIncludeKeywords: ['engineering'],
              titleIncludeKeywords: ['developer', 'architect'],
              titleExcludeKeywords: ['rf', 'sales'],
              locationIncludeKeywords: ['berlin', 'remote'],
            },
          },
          policy: greenhouseTestPolicy,
        },
      },
    };

    const memory = createMemoryDirectStore();
    const ingestionInputs: ProductionSourceIngestionInput[] = [];
    const candidate = makeCandidate(
      '9801',
      'Senior TypeScript Engineer',
      'Build backend services in Berlin.',
    );

    await withMockDecisionsServer(
      () => APPLY_AT_68_4,
      async ({ port, caPem }) => {
        const exitCode = await runWorker({
          env: prodEnv,
          logger: captureSilentLogger(),
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '98000000-0000-4000-8000-000000000001',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () =>
              Promise.resolve(greenhouseConfigWithPrefilter),
            runSourceIngestion: (ingestionInput) => {
              ingestionInputs.push(ingestionInput);
              return Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 1,
              });
            },
            listActiveDatasetCandidates: () => Promise.resolve([candidate]),
            directRankStore: memory.store,
            liveTransport: {
              endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
              caPem,
              lookup: () =>
                Promise.resolve([{ address: '127.0.0.1', family: 4 as const }]),
            },
            saveWorkerRunSummary: () => Promise.resolve(),
            terminate: () => Promise.resolve(),
          },
        });

        expect(exitCode).toBe(0);
      },
    );

    const greenhouseInput = ingestionInputs.find(
      (entry) => entry.source === 'greenhouse',
    );
    expect(greenhouseInput).toBeDefined();
    if (greenhouseInput?.settings.source !== 'greenhouse') {
      return;
    }

    const effectiveFilters = greenhouseInput.settings.settings
      .filters as Record<string, unknown>;
    expect(effectiveFilters.boards).toStrictEqual([
      'acmecloud',
      'example-platform',
    ]);
    expect(effectiveFilters.departmentIncludeKeywords).toStrictEqual([
      'engineering',
    ]);

    const mergedTitleInclude = effectiveFilters.titleIncludeKeywords;
    expect(Array.isArray(mergedTitleInclude)).toBe(true);
    if (Array.isArray(mergedTitleInclude)) {
      expect(mergedTitleInclude).toHaveLength(3);
      expect(new Set(mergedTitleInclude)).toStrictEqual(
        new Set(['developer', 'architect', 'engineer']),
      );
    }

    const mergedTitleExclude = effectiveFilters.titleExcludeKeywords;
    expect(Array.isArray(mergedTitleExclude)).toBe(true);
    if (Array.isArray(mergedTitleExclude)) {
      expect(mergedTitleExclude).toHaveLength(3);
      expect(new Set(mergedTitleExclude)).toStrictEqual(
        new Set(['rf', 'sales', 'principal']),
      );
    }

    const mergedLocationInclude = effectiveFilters.locationIncludeKeywords;
    expect(Array.isArray(mergedLocationInclude)).toBe(true);
    if (Array.isArray(mergedLocationInclude)) {
      expect(mergedLocationInclude).toHaveLength(3);
      expect(new Set(mergedLocationInclude)).toStrictEqual(
        new Set(['berlin', 'remote', 'germany']),
      );
    }

    // Jobicy settings remain untouched by Greenhouse prefilter inheritance
    const jobicyInput = ingestionInputs.find(
      (entry) => entry.source === 'jobicy',
    );
    expect(jobicyInput?.settings.source).toBe('jobicy');
    if (jobicyInput?.settings.source === 'jobicy') {
      expect(jobicyInput.settings.settings.filters).toStrictEqual(
        fixtureSettings.filters,
      );
    }
  });
});

describe('Ashby production pipeline & SourceStrategy registry (Issue #104)', () => {
  it('enforces Ashby SSRF allowlist and merges workerConfig.prefilter via SourceStrategy registry', async () => {
    expect(Object.keys(SOURCE_STRATEGIES).sort()).toStrictEqual([
      'ashby',
      'greenhouse',
      'himalayas',
      'jobicy',
      'lever',
    ]);
    const ashbyStrategy = getSourceStrategy('ashby');
    expect(ashbyStrategy.key).toBe('ashby');
    expect(ashbyStrategy.commitMode).toBe('deferred_batches');
    expect(ashbyStrategy.failIfAllBoardsSkipped).toBe(true);
    expect(ashbyStrategy.expectedItems(ashbyTestSettings)).toBe(0);

    const prodConfig = loadRuntimeConfig(prodEnv);
    const resolvedAshby = resolveSourceSettings({
      runtime: prodConfig,
      source: 'ashby',
      settings: ashbyTestSettings,
      now: '2026-12-30T10:00:00.000Z',
    });
    expect(resolvedAshby.kind).toBe('fixture_ready');
    if (resolvedAshby.kind !== 'fixture_ready') {
      return;
    }

    for (const allowedUrl of [
      'https://api.ashbyhq.com/posting-api/job-board/acme-cloud',
      'https://api.ashbyhq.com/posting-api/job-board/example.io',
    ]) {
      expect(
        isAllowedTarget(resolvedAshby, {
          source: 'ashby',
          phase: 'feed',
          url: new URL(allowedUrl),
        }),
        allowedUrl,
      ).toBe(true);
    }

    const disallowedTargets = [
      {
        label: 'unconfigured Ashby board',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/unconfigured-board',
        ),
      },
      {
        label: 'query string disallowed on Ashby feed URL',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/acme-cloud?includeCompensation=true',
        ),
      },
      {
        label: 'extra path segment disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/acme-cloud/jobs',
        ),
      },
      {
        label: 'encoded path traversal disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/..%2Fother',
        ),
      },
      {
        label: 'other Ashby host disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://jobs.ashbyhq.com/posting-api/job-board/acme-cloud',
        ),
      },
      {
        label: 'unrelated host disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL('https://evil.example/posting-api/job-board/acme-cloud'),
      },
      {
        label: 'non-HTTPS scheme disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL('http://api.ashbyhq.com/posting-api/job-board/acme-cloud'),
      },
      {
        label: 'status phase disallowed for ashby',
        source: 'ashby' as const,
        phase: 'status' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/acme-cloud',
        ),
      },
      {
        label: 'mismatched source key disallowed',
        source: 'greenhouse' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.ashbyhq.com/posting-api/job-board/acme-cloud',
        ),
      },
    ];
    for (const target of disallowedTargets) {
      expect(isAllowedTarget(resolvedAshby, target), target.label).toBe(false);
    }

    const dispatch = vi.fn<HttpsDispatch>().mockResolvedValue({
      status: 302,
      retryAfter: [],
      contentType: [],
      contentEncoding: [],
      contentLength: [],
      body: {
        read: () => Promise.resolve(null),
        isExhausted: () => true,
        close: () => undefined,
      },
    });
    const attempt = createHttpAttempt({
      now: () => '2026-12-30T10:00:00.000Z',
      elapsedMs: () => 0,
      lookup: () => Promise.resolve(['8.8.8.8']),
      dispatch,
      isAllowedTarget: (target) => isAllowedTarget(resolvedAshby, target),
      scheduleTimeout: () => () => undefined,
    });

    const blockedResult = await attempt({
      request: {
        source: 'ashby',
        phase: 'feed',
        url: 'https://api.ashbyhq.com/posting-api/job-board/acme-cloud?includeCompensation=true',
      },
      attemptId: {
        runId: '10400000-0000-4000-8000-000000000001',
        source: 'ashby',
        phase: 'feed',
        requestOrdinal: 0,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(blockedResult.kind).toBe('not_dispatched');
    if (blockedResult.kind === 'not_dispatched') {
      expect(blockedResult.reason).toBe('invalid_target');
    }
    expect(dispatch).not.toHaveBeenCalled();

    const redirectResult = await attempt({
      request: {
        source: 'ashby',
        phase: 'feed',
        url: 'https://api.ashbyhq.com/posting-api/job-board/acme-cloud',
      },
      attemptId: {
        runId: '10400000-0000-4000-8000-000000000001',
        source: 'ashby',
        phase: 'feed',
        requestOrdinal: 1,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(redirectResult.kind).toBe('failed');
    if (redirectResult.kind === 'failed') {
      expect(redirectResult.reason).toBe('redirect');
    }
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Prefilter inheritance into Ashby effective filters via SourceStrategy registry
    const ashbyConfigWithPrefilter = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-ashby-prefilter',
      profile: example.profile,
      prefilter: {
        titleIncludeKeywords: ['engineer', 'developer'],
        titleExcludeKeywords: ['principal', 'rf'],
        locationIncludeKeywords: ['germany', 'remote'],
      },
      sources: {
        jobicy: {
          enabled: true,
          settings: fixtureSettings,
          policy: fixturePolicy,
        },
        ashby: {
          enabled: true,
          settings: {
            ...ashbyTestSettings,
            filters: {
              boards: ['acme-cloud', 'example.io'],
              departmentIncludeKeywords: ['engineering', 'ai'],
              titleIncludeKeywords: ['developer', 'ai'],
              titleExcludeKeywords: ['rf', 'sales'],
              locationIncludeKeywords: ['berlin', 'remote'],
            },
          },
          policy: ashbyTestPolicy,
        },
      },
    };

    const memory = createMemoryDirectStore();
    const ingestionInputs: ProductionSourceIngestionInput[] = [];
    const summaries: WorkerRunSummary[] = [];
    const candidate = makeCandidate(
      '10401',
      'Senior TypeScript Engineer',
      'Build backend services in Berlin.',
    );

    await withMockDecisionsServer(
      () => APPLY_AT_68_4,
      async ({ port, caPem }) => {
        const exitCode = await runWorker({
          env: prodEnv,
          logger: captureSilentLogger(),
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '10400000-0000-4000-8000-000000000002',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () =>
              Promise.resolve(ashbyConfigWithPrefilter),
            runSourceIngestion: (ingestionInput) => {
              ingestionInputs.push(ingestionInput);
              return Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 1,
              });
            },
            listActiveDatasetCandidates: () => Promise.resolve([candidate]),
            directRankStore: memory.store,
            liveTransport: {
              endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
              caPem,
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

        expect(exitCode).toBe(0);
      },
    );

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.sources).toStrictEqual(['jobicy', 'ashby']);

    const ashbyInput = ingestionInputs.find(
      (entry) => entry.source === 'ashby',
    );
    expect(ashbyInput).toBeDefined();
    if (ashbyInput?.settings.source !== 'ashby') {
      return;
    }

    const effectiveFilters = ashbyInput.settings.settings.filters;
    expect(effectiveFilters.boards).toStrictEqual(['acme-cloud', 'example.io']);
    expect(effectiveFilters.departmentIncludeKeywords).toStrictEqual([
      'engineering',
      'ai',
    ]);
    expect(effectiveFilters.titleIncludeKeywords).toHaveLength(3);
    expect(new Set(effectiveFilters.titleIncludeKeywords)).toStrictEqual(
      new Set(['developer', 'ai', 'engineer']),
    );
    expect(effectiveFilters.titleExcludeKeywords).toHaveLength(3);
    expect(new Set(effectiveFilters.titleExcludeKeywords)).toStrictEqual(
      new Set(['rf', 'sales', 'principal']),
    );
    expect(effectiveFilters.locationIncludeKeywords).toHaveLength(3);
    expect(new Set(effectiveFilters.locationIncludeKeywords)).toStrictEqual(
      new Set(['berlin', 'remote', 'germany']),
    );

    const jobicyInput = ingestionInputs.find(
      (entry) => entry.source === 'jobicy',
    );
    expect(jobicyInput?.settings.source).toBe('jobicy');
    if (jobicyInput?.settings.source === 'jobicy') {
      expect(jobicyInput.settings.settings.filters).toStrictEqual(
        fixtureSettings.filters,
      );
    }
  });

  it('propagates centralized prefilter across all four sources before ingestion', async () => {
    const himalayasPolicy = himalayasTestSettings.policy;
    if (himalayasPolicy === null) {
      throw new Error('Expected himalayasTestSettings.policy to be defined');
    }
    const centralizedPrefilter = {
      titleIncludeKeywords: ['software engineer', 'developer'],
      titleExcludeKeywords: ['principal', 'forward deployed', 'finops'],
      locationIncludeKeywords: ['germany', 'europe', 'remote'],
      seniorityExcludeKeywords: ['executive', 'director'],
      departmentIncludeKeywords: ['engineering', 'software'],
      departmentExcludeKeywords: ['sales', 'recruiting'],
    };

    const configAllFour = {
      schemaVersion: 1 as const,
      datasetId: fixtureDatasetId,
      scopeId: 'prod-eu-centralized-prefilter',
      profile: example.profile,
      prefilter: centralizedPrefilter,
      sources: {
        jobicy: {
          enabled: true,
          settings: fixtureSettings,
          policy: fixturePolicy,
        },
        himalayas: {
          enabled: true,
          settings: himalayasTestSettings,
          policy: himalayasPolicy,
        },
        greenhouse: {
          enabled: true,
          settings: {
            ...greenhouseTestSettings,
            filters: {
              boards: ['acmecloud'],
              departmentIncludeKeywords: ['platform'],
              departmentExcludeKeywords: ['legal'],
            },
          },
          policy: greenhouseTestPolicy,
        },
        ashby: {
          enabled: true,
          settings: {
            ...ashbyTestSettings,
            filters: {
              boards: ['acme-cloud'],
              departmentIncludeKeywords: ['product'],
              departmentExcludeKeywords: ['finance'],
            },
          },
          policy: ashbyTestPolicy,
        },
      },
    };

    const memory = createMemoryDirectStore();
    const ingestionInputs: ProductionSourceIngestionInput[] = [];
    const candidate = makeCandidate(
      '9901',
      'Senior Software Engineer',
      'Build TypeScript services in Berlin.',
    );

    await withMockDecisionsServer(
      () => APPLY_AT_68_4,
      async ({ port, caPem }) => {
        const exitCode = await runWorker({
          env: prodEnv,
          logger: captureSilentLogger(),
          signal: new AbortController().signal,
          now: () => 0,
          utcNow: () => epoch,
          wait: () => Promise.resolve(),
          createRunId: () => '99000000-0000-4000-8000-000000000001',
          checkDatabase: () => Promise.resolve(),
          production: {
            readWorkerJobConfig: () => Promise.resolve(configAllFour),
            runSourceIngestion: (ingestionInput) => {
              ingestionInputs.push(ingestionInput);
              return Promise.resolve({
                kind: 'completed' as const,
                exitCode: 0 as const,
                fetchedCount: 1,
              });
            },
            listActiveDatasetCandidates: () => Promise.resolve([candidate]),
            directRankStore: memory.store,
            liveTransport: {
              endpoint: `https://127.0.0.1:${String(port)}/v1beta/decisions`,
              caPem,
              lookup: () =>
                Promise.resolve([{ address: '127.0.0.1', family: 4 as const }]),
            },
            saveWorkerRunSummary: () => Promise.resolve(),
            terminate: () => Promise.resolve(),
          },
        });

        expect(exitCode).toBe(0);
      },
    );

    expect(ingestionInputs.map((entry) => entry.source)).toStrictEqual([
      'jobicy',
      'himalayas',
      'greenhouse',
      'ashby',
    ]);

    const jobicyInput = ingestionInputs.find(
      (entry) => entry.source === 'jobicy',
    );
    expect(jobicyInput?.settings.prefilter).toStrictEqual(centralizedPrefilter);

    const himalayasInput = ingestionInputs.find(
      (entry) => entry.source === 'himalayas',
    );
    expect(himalayasInput?.settings.prefilter).toStrictEqual(
      centralizedPrefilter,
    );

    const greenhouseInput = ingestionInputs.find(
      (entry) => entry.source === 'greenhouse',
    );
    if (greenhouseInput?.settings.source === 'greenhouse') {
      expect(
        new Set(
          greenhouseInput.settings.settings.filters.departmentIncludeKeywords,
        ),
      ).toStrictEqual(new Set(['platform', 'engineering', 'software']));
      expect(
        new Set(
          greenhouseInput.settings.settings.filters.departmentExcludeKeywords,
        ),
      ).toStrictEqual(new Set(['legal', 'sales', 'recruiting']));
      expect(
        new Set(greenhouseInput.settings.settings.filters.titleExcludeKeywords),
      ).toStrictEqual(new Set(['principal', 'forward deployed', 'finops']));
    }

    const ashbyInput = ingestionInputs.find(
      (entry) => entry.source === 'ashby',
    );
    if (ashbyInput?.settings.source === 'ashby') {
      expect(
        new Set(ashbyInput.settings.settings.filters.departmentIncludeKeywords),
      ).toStrictEqual(new Set(['product', 'engineering', 'software']));
      expect(
        new Set(ashbyInput.settings.settings.filters.departmentExcludeKeywords),
      ).toStrictEqual(new Set(['finance', 'sales', 'recruiting']));
      expect(
        new Set(ashbyInput.settings.settings.filters.titleExcludeKeywords),
      ).toStrictEqual(new Set(['principal', 'forward deployed', 'finops']));
    }
  });
});

describe('Lever production pipeline & SourceStrategy registry (Issue #108)', () => {
  it('enforces Lever global and EU SSRF allowlist and inherits full workerConfig prefilter', async () => {
    expect(Object.keys(SOURCE_STRATEGIES).sort()).toStrictEqual([
      'ashby',
      'greenhouse',
      'himalayas',
      'jobicy',
      'lever',
    ]);
    expect(SOURCE_ORDER).toContain('lever');

    const leverPolicy: SourcePolicy = {
      source: 'lever',
      revision: 'lever-test-v1',
      references: [
        'https://github.com/lever/postings-api',
        'https://www.lever.co/legal/terms-of-service',
      ],
      verifiedOn: '2027-01-01',
      validUntil: '2028-01-01T00:00:00.000Z',
      scope: 'private_local',
      collect: 'allowed',
      status: 'allowed',
      store: 'allowed',
      display: 'allowed',
      measure: 'allowed',
      export: 'blocked',
      ai: 'blocked',
      attribution: {
        name: 'Lever',
        url: 'https://www.lever.co/',
      },
      retention: 'lever_curated',
      retainNonIdentifyingAggregates: true,
    };

    const leverSettings: SettingsFor<'lever'> = {
      source: 'lever',
      enabled: true,
      policy: leverPolicy,
      hostname: 'api.lever.co',
      feedEndpoint: 'https://api.lever.co/v0/postings',
      euHostname: 'api.eu.lever.co',
      euFeedEndpoint: 'https://api.eu.lever.co/v0/postings',
      filters: {
        boards: ['acme-global'],
        euBoards: ['acme-eu'],
        departmentIncludeKeywords: ['platform', 'engineering'],
        departmentExcludeKeywords: ['legal'],
        locationIncludeKeywords: ['berlin', 'remote'],
        titleIncludeKeywords: ['developer', 'ai'],
        titleExcludeKeywords: ['rf', 'sales'],
        seniorityExcludeKeywords: ['intern', 'director'],
      },
      budgets: {
        maxPages: 10,
        maxRecords: 100,
        maxFeedAttempts: 20,
        maxStatusAttempts: 0,
        maxAttempts: 20,
        maxFeedBodyBytes: 8 * 1024 ** 2,
        maxStatusBodyBytes: 0,
        maxFeedBytes: 64 * 1024 ** 2,
        maxStatusBytes: 0,
        maxBytes: 64 * 1024 ** 2,
        maxElapsedMs: 360_000,
        feedElapsedMs: 300_000,
        attemptTimeoutMs: 15_000,
        minRequestSpacingMs: 1_000,
        maxRetainedRecords: 2_800,
        confirmationIntervalMs: 86_400_000,
        maxRetries: 1,
      },
    };

    const leverStrategy = getSourceStrategy('lever');
    expect(leverStrategy.key).toBe('lever');
    expect(leverStrategy.commitMode).toBe('deferred_batches');
    expect(leverStrategy.failIfAllBoardsSkipped).toBe(true);
    expect(leverStrategy.expectedItems(leverSettings)).toBe(0);

    const prodConfig = loadRuntimeConfig(prodEnv);
    const resolvedLever = resolveSourceSettings({
      runtime: prodConfig,
      source: 'lever',
      settings: leverSettings,
      now: '2027-01-01T10:00:00.000Z',
    });
    expect(resolvedLever.kind).toBe('fixture_ready');
    if (resolvedLever.kind !== 'fixture_ready') {
      return;
    }

    for (const allowedUrl of [
      'https://api.lever.co/v0/postings/acme-global?mode=json',
      'https://api.eu.lever.co/v0/postings/acme-eu?mode=json',
    ]) {
      const target = {
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(allowedUrl),
      };
      expect(
        leverStrategy.isAllowedTarget(leverSettings, target),
        `strategy ${allowedUrl}`,
      ).toBe(true);
      expect(
        isAllowedForEffectiveSource(resolvedLever, target),
        `effective ${allowedUrl}`,
      ).toBe(true);
      expect(isAllowedTarget(resolvedLever, target), allowedUrl).toBe(true);
    }

    const disallowedTargets = [
      {
        label: 'EU site requested against global api.lever.co',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('https://api.lever.co/v0/postings/acme-eu?mode=json'),
      },
      {
        label: 'global site requested against EU api.eu.lever.co',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.eu.lever.co/v0/postings/acme-global?mode=json',
        ),
      },
      {
        label: 'unconfigured site on global host',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.lever.co/v0/postings/unconfigured-site?mode=json',
        ),
      },
      {
        label: 'unconfigured site on EU host',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.eu.lever.co/v0/postings/unconfigured-site?mode=json',
        ),
      },
      {
        label: 'missing ?mode=json query parameter',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('https://api.lever.co/v0/postings/acme-global'),
      },
      {
        label: 'altered mode query parameter',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('https://api.lever.co/v0/postings/acme-global?mode=xml'),
      },
      {
        label: 'extra query parameter alongside mode=json',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.lever.co/v0/postings/acme-global?mode=json&skip=10',
        ),
      },
      {
        label: 'extra path segment disallowed',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL(
          'https://api.lever.co/v0/postings/acme-global/extra?mode=json',
        ),
      },
      {
        label: 'non-HTTPS scheme disallowed',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('http://api.lever.co/v0/postings/acme-global?mode=json'),
      },
      {
        label: 'jobs.lever.co host disallowed',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('https://jobs.lever.co/v0/postings/acme-global?mode=json'),
      },
      {
        label: 'arbitrary lever.co subdomain disallowed',
        source: 'lever' as const,
        phase: 'feed' as const,
        url: new URL('https://evil.lever.co/v0/postings/acme-global?mode=json'),
      },
      {
        label: 'status phase disallowed for lever',
        source: 'lever' as const,
        phase: 'status' as const,
        url: new URL('https://api.lever.co/v0/postings/acme-global?mode=json'),
      },
      {
        label: 'mismatched source key disallowed',
        source: 'ashby' as const,
        phase: 'feed' as const,
        url: new URL('https://api.lever.co/v0/postings/acme-global?mode=json'),
      },
    ];
    for (const target of disallowedTargets) {
      expect(
        leverStrategy.isAllowedTarget(leverSettings, target),
        `strategy: ${target.label}`,
      ).toBe(false);
      expect(
        isAllowedForEffectiveSource(resolvedLever, target),
        `effective: ${target.label}`,
      ).toBe(false);
    }

    const dispatch = vi.fn<HttpsDispatch>().mockResolvedValue({
      status: 302,
      retryAfter: [],
      contentType: [],
      contentEncoding: [],
      contentLength: [],
      body: {
        read: () => Promise.resolve(null),
        isExhausted: () => true,
        close: () => undefined,
      },
    });
    const attempt = createHttpAttempt({
      now: () => '2027-01-01T10:00:00.000Z',
      elapsedMs: () => 0,
      lookup: () => Promise.resolve(['8.8.8.8']),
      dispatch,
      isAllowedTarget: (target) => isAllowedTarget(resolvedLever, target),
      scheduleTimeout: () => () => undefined,
    });

    const blockedCrossRegion = await attempt({
      request: {
        source: 'lever',
        phase: 'feed',
        url: 'https://api.lever.co/v0/postings/acme-eu?mode=json',
      },
      attemptId: {
        runId: '10800000-0000-4000-8000-000000000001',
        source: 'lever',
        phase: 'feed',
        requestOrdinal: 0,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(blockedCrossRegion.kind).toBe('not_dispatched');
    if (blockedCrossRegion.kind === 'not_dispatched') {
      expect(blockedCrossRegion.reason).toBe('invalid_target');
    }
    expect(dispatch).not.toHaveBeenCalled();

    const redirectResult = await attempt({
      request: {
        source: 'lever',
        phase: 'feed',
        url: 'https://api.eu.lever.co/v0/postings/acme-eu?mode=json',
      },
      attemptId: {
        runId: '10800000-0000-4000-8000-000000000001',
        source: 'lever',
        phase: 'feed',
        requestOrdinal: 1,
        attemptNumber: 1,
      },
      maxBodyBytes: 64 * 1024,
      deadlineMs: 15_000,
      signal: new AbortController().signal,
      authorizeAndStart: async (start) => ({
        started: true,
        response: await start(),
      }),
    });
    expect(redirectResult.kind).toBe('failed');
    if (redirectResult.kind === 'failed') {
      expect(redirectResult.reason).toBe('redirect');
    }
    expect(dispatch).toHaveBeenCalledTimes(1);

    const prefilter = {
      departmentIncludeKeywords: ['engineering', 'software'],
      departmentExcludeKeywords: ['sales', 'legal'],
      locationIncludeKeywords: ['germany', 'remote'],
      titleIncludeKeywords: ['engineer', 'developer'],
      titleExcludeKeywords: ['principal', 'rf'],
      seniorityExcludeKeywords: ['director', 'executive'],
    };

    const withPrefilter = applyPrefilterForEffectiveSource(
      resolvedLever,
      prefilter,
    );
    expect(withPrefilter.source).toBe('lever');
    if (withPrefilter.source !== 'lever') {
      return;
    }

    const mergedFilters = withPrefilter.settings.filters;
    expect(mergedFilters.boards).toStrictEqual(['acme-global']);
    expect(mergedFilters.euBoards).toStrictEqual(['acme-eu']);
    expect(mergedFilters.departmentIncludeKeywords).toHaveLength(3);
    expect(new Set(mergedFilters.departmentIncludeKeywords)).toStrictEqual(
      new Set(['platform', 'engineering', 'software']),
    );
    expect(mergedFilters.departmentExcludeKeywords).toHaveLength(2);
    expect(new Set(mergedFilters.departmentExcludeKeywords)).toStrictEqual(
      new Set(['legal', 'sales']),
    );
    expect(mergedFilters.locationIncludeKeywords).toHaveLength(3);
    expect(new Set(mergedFilters.locationIncludeKeywords)).toStrictEqual(
      new Set(['berlin', 'remote', 'germany']),
    );
    expect(mergedFilters.titleIncludeKeywords).toHaveLength(3);
    expect(new Set(mergedFilters.titleIncludeKeywords)).toStrictEqual(
      new Set(['developer', 'ai', 'engineer']),
    );
    expect(mergedFilters.titleExcludeKeywords).toHaveLength(3);
    expect(new Set(mergedFilters.titleExcludeKeywords)).toStrictEqual(
      new Set(['rf', 'sales', 'principal']),
    );
    expect(mergedFilters.seniorityExcludeKeywords).toHaveLength(3);
    expect(new Set(mergedFilters.seniorityExcludeKeywords)).toStrictEqual(
      new Set(['intern', 'director', 'executive']),
    );
  });
});
