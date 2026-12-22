import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntimeConfig } from '@job-scout/core';
import { onTestFinished, vi, type Mock } from 'vitest';
import {
  feedEnvelope,
  fixtureVacancy,
} from '../ingestion/test-fixtures/jobicy-feed/envelopes.ts';
import {
  fixtureSettings,
  observedAt,
  runId,
} from '../ingestion/test-fixtures/jobicy-feed/settings.ts';
import { runFixtureEnvironment } from '../ingestion/test-fixtures/jobicy-run/fixture-runtime.ts';
import {
  datasetId,
  example,
  syntheticKey,
} from '../screening/test-fixtures/ranking-decisions/campaign.ts';
import type { ForegroundInput, ForegroundEffects } from './session.ts';

export function vacancies(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...fixtureVacancy,
    id: 100 + index,
    jobTitle: `Synthetic vacancy ${100 + index}`,
    url: `https://jobicy.com/jobs/${100 + index}-fixture`,
    jobDescription: '<p>Maintain the synthetic café platform. Test it.</p>',
  }));
}

interface ForegroundFixture {
  input: ForegroundInput;
  effects: ForegroundEffects & {
    dispatchSource: Mock<ForegroundEffects['dispatchSource']>;
  };
  controller: AbortController;
  advance: (ms: number) => void;
  refusedIds: Set<number>;
  heldIds: Set<number>;
}

export async function foregroundFixture(
  jobs = vacancies(1),
): Promise<ForegroundFixture> {
  const root = await mkdtemp(join(tmpdir(), 'job-scout-52-'));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const privateRoot = join(root, 'reports');
  await mkdir(privateRoot, { mode: 0o700 });
  const profilePath = join(root, 'profile.json');
  await writeFile(profilePath, JSON.stringify(example.profile), {
    mode: 0o600,
  });
  const input: ForegroundInput = {
    mode: 'offline',
    sessionId: runId,
    datasetId,
    target: loadRuntimeConfig(runFixtureEnvironment),
    settings: fixtureSettings,
    profilePath,
    privateRoot,
    limits: {
      elapsedMs: 1_800_000,
      finalizationMs: 30_000,
      records: 300,
      reportEntries: 300,
      reportBytes: 4 * 1024 ** 2,
      requests: 1,
    },
  };
  let elapsed = 0;
  let utc = Date.parse(observedAt);
  const controller = new AbortController();
  const refusedIds = new Set<number>();
  const heldIds = new Set<number>();
  const dispatchSource = vi.fn<ForegroundEffects['dispatchSource']>(
    ({ url }) => {
      const target = new URL(url);
      const ids = target.searchParams.get('ids');
      const members =
        ids
          ?.split(',')
          .map(Number)
          .filter((id) => !heldIds.has(id)) ?? [];
      const cursor = Number(target.searchParams.get('cursor') ?? 0);
      const page = jobs.slice(cursor, cursor + 50);
      const next =
        cursor + page.length < jobs.length
          ? String(cursor + page.length)
          : null;
      const status = (id: number) => {
        if (refusedIds.has(id)) {
          return 'closed';
        }
        return 'active';
      };
      const envelope =
        ids === null
          ? feedEnvelope(page, next)
          : {
              success: true,
              statusCode: 200,
              checkedAt: new Date(utc).toISOString(),
              jobCount: members.length,
              jobs: members.map((id) => ({
                id,
                status: status(id),
              })),
            };
      const bytes = Buffer.from(JSON.stringify(envelope));
      let offset = 0;
      return Promise.resolve({
        status: 200,
        retryAfter: [],
        contentType: ['application/json'],
        contentEncoding: [],
        contentLength: [String(bytes.length)],
        body: {
          read(maxBytes) {
            if (offset >= bytes.length) {
              return Promise.resolve(null);
            }
            const chunk = bytes.subarray(offset, offset + maxBytes);
            offset += chunk.length;
            return Promise.resolve(chunk);
          },
          isExhausted: () => offset >= bytes.length,
          close() {
            offset = bytes.length;
          },
        },
      });
    },
  );
  const loadCredential = vi.fn(() => Promise.resolve(syntheticKey));
  function advance(ms: number) {
    utc += ms;
    elapsed += ms;
  }
  const effects = {
    utcNow: () => utc,
    now: () => elapsed,
    wait: vi.fn((ms: number) => {
      advance(ms);
      return Promise.resolve();
    }),
    signal: controller.signal,
    lookupSource: vi.fn(() => Promise.resolve(['93.184.215.14'])),
    dispatchSource,
    loadCredential,
  } satisfies ForegroundEffects;
  return { input, effects, controller, advance, refusedIds, heldIds };
}
