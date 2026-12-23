import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { loadRuntimeConfig, screeningLimits } from '@job-scout/core';
import { createFirestore, readForegroundDataset } from '@job-scout/firestore';
import type { SettingsFor } from '../ingestion/config.ts';
import { isVerifiedFixtureTarget } from '../ingestion/run.ts';
import { runOwnerCommand } from './owner-cli.ts';
import {
  runForeground,
  type ForegroundDiagnosticReasonCode,
  type ForegroundEffects,
  type ForegroundResult,
} from './session.ts';

const dayMs = 86_400_000;
const mebibyte = 1024 ** 2;

function fixtureSettings(utc: number): SettingsFor<'jobicy'> {
  return {
    source: 'jobicy',
    enabled: true,
    hostname: 'jobicy.com',
    feedEndpoint: 'https://jobicy.com/api/jobs',
    statusEndpoint: 'https://jobicy.com/api/jobs/status',
    policy: {
      source: 'jobicy',
      revision: 'synthetic-foreground',
      references: ['https://jobicy.com/jobs-rss-feed'],
      verifiedOn: new Date(utc).toISOString().slice(0, 10),
      validUntil: new Date(utc + dayMs).toISOString(),
      scope: 'private_local',
      collect: 'allowed',
      status: 'allowed',
      store: 'allowed',
      display: 'allowed',
      measure: 'allowed',
      export: 'blocked',
      ai: 'blocked',
      attribution: { name: 'Jobicy', url: 'https://jobicy.com/' },
      retention: 'jobicy_pilot',
      retainNonIdentifyingAggregates: false,
    },
    filters: {
      count: 50,
      geo: 'germany,europe,anywhere',
      industry: 'engineering',
    },
    budgets: {
      maxPages: 2,
      maxRecords: 100,
      maxFeedAttempts: 4,
      maxStatusAttempts: 6,
      maxAttempts: 10,
      maxFeedBodyBytes: 4 * mebibyte,
      maxStatusBodyBytes: 32 * 1024,
      maxFeedBytes: 16 * mebibyte,
      maxStatusBytes: 192 * 1024,
      maxBytes: 16 * mebibyte + 192 * 1024,
      maxElapsedMs: 210_000,
      feedElapsedMs: 30_000,
      attemptTimeoutMs: 4_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 300,
      confirmationIntervalMs: dayMs,
      maxRetries: 1,
    },
  };
}

const fixtureDispatch: ForegroundEffects['dispatchSource'] = ({ url }) => {
  const parsed = new URL(url);
  const ids = parsed.searchParams.get('ids');
  const isFeed = parsed.pathname === '/api/jobs';
  const collection = isFeed
    ? [
        {
          id: 17,
          jobTitle: 'Fictional Platform Engineer',
          companyName: 'Synthetic Junction',
          url: 'https://jobicy.com/jobs/17-synthetic-example',
          jobDescription:
            '<p>Build an offline tool. Review it with the team.</p>',
        },
      ]
    : (ids?.split(',') ?? []).map((id) => ({
        id: Number(id),
        status: 'active',
      }));
  const envelope = isFeed
    ? {
        jobs: collection,
        nextCursor: null,
        hasMore: false,
        apiVersion: 'fixture',
      }
    : { jobs: collection, checkedAt: new Date().toISOString() };
  const body = Buffer.from(
    JSON.stringify({
      success: true,
      statusCode: 200,
      jobCount: collection.length,
      ...envelope,
    }),
  );
  let offset = 0;
  return Promise.resolve({
    status: 200,
    retryAfter: [],
    contentType: ['application/json'],
    contentEncoding: [],
    contentLength: [String(body.length)],
    body: {
      read(maxBytes) {
        if (offset >= body.length) {
          return Promise.resolve(null);
        }
        const chunk = body.subarray(offset, offset + maxBytes);
        offset += chunk.length;
        return Promise.resolve(chunk);
      },
      isExhausted: () => offset >= body.length,
      close() {
        offset = body.length;
      },
    },
  });
};

async function runCommand(signal: AbortSignal) {
  const { values } = parseArgs({
    options: {
      profile: { type: 'string' },
      'report-root': { type: 'string' },
      'session-id': { type: 'string' },
      'auto-session-id': { type: 'boolean' },
      'collection-only': { type: 'boolean' },
      'owner-config': { type: 'string' },
      'activate-first-test': { type: 'boolean' },
    },
  });
  const target = loadRuntimeConfig(process.env);
  if (values['owner-config'] || values['activate-first-test']) {
    if (
      !values['owner-config'] ||
      !values['activate-first-test'] ||
      values.profile ||
      values['report-root'] ||
      values['session-id'] ||
      values['collection-only']
    ) {
      throw new Error('Invalid first-test command');
    }
    return runOwnerCommand(values['owner-config'], target, signal, {
      autoSessionId: values['auto-session-id'] ?? false,
    });
  }
  if (
    !values.profile ||
    !values['report-root'] ||
    target.firestore.mode !== 'emulator' ||
    target.providerMode !== 'offline' ||
    !isVerifiedFixtureTarget({
      environment: target.environment,
      emulatorHost: target.firestore.emulatorHost,
      projectId: target.googleCloudProject,
    })
  ) {
    throw new Error('Invalid offline command');
  }
  const db = createFirestore(target);
  let datasetId: string;
  try {
    datasetId = (await readForegroundDataset(db)) ?? randomUUID();
  } finally {
    await db.terminate();
  }
  return runForeground(
    {
      mode: 'offline',
      target,
      datasetId,
      sessionId: values['auto-session-id']
        ? randomUUID()
        : (values['session-id'] ?? randomUUID()),
      ...(values['auto-session-id'] ? { autoSessionId: true } : {}),
      profilePath: values.profile,
      privateRoot: values['report-root'],
      settings: fixtureSettings(Date.now()),
      collectionOnly: values['collection-only'] ?? false,
      limits: {
        elapsedMs: 1_800_000,
        finalizationMs: screeningLimits.finalizationMs,
        records: screeningLimits.maxRecords,
        reportEntries: screeningLimits.maxRecords,
        reportBytes: screeningLimits.maxReportBytes,
        requests: 0,
      },
    },
    {
      now: () => performance.now(),
      utcNow: Date.now,
      signal,
      async wait(ms) {
        await sleep(ms, undefined, { signal });
      },
      lookupSource: () => Promise.resolve(['93.184.215.14']),
      dispatchSource: fixtureDispatch,
      loadCredential: () =>
        Promise.reject(new Error('Offline credential unavailable')),
    },
  );
}

function formatDiagnosticSummary(result: ForegroundResult): string {
  const { diagnostics } = result;
  if (!diagnostics) {
    return `outcome=${result.outcome}`;
  }
  const parts = [
    `outcome=${result.outcome}`,
    `reasonCode=${diagnostics.reasonCode}`,
  ];
  if (diagnostics.ledgerRemaining !== undefined) {
    parts.push(`ledgerRemaining=${diagnostics.ledgerRemaining}`);
  }
  if (diagnostics.quotaRemaining !== undefined) {
    parts.push(`quotaRemaining=${diagnostics.quotaRemaining}`);
  }
  if (diagnostics.storageUsed !== undefined) {
    parts.push(`storageUsed=${diagnostics.storageUsed}`);
  }
  if (diagnostics.storageLimit !== undefined) {
    parts.push(`storageLimit=${diagnostics.storageLimit}`);
  }
  if (diagnostics.elapsedMs !== undefined) {
    parts.push(`elapsedMs=${Math.round(diagnostics.elapsedMs)}`);
  }
  if (diagnostics.deadlineMs !== undefined) {
    parts.push(`deadlineMs=${Math.round(diagnostics.deadlineMs)}`);
  }
  return parts.join(' ');
}

const controller = new AbortController();
const onInterrupt = () => {
  controller.abort(130);
};
const onTerminate = () => {
  controller.abort(143);
};
process.once('SIGINT', onInterrupt);
process.once('SIGTERM', onTerminate);
try {
  const result = await runCommand(controller.signal);
  console.log(JSON.stringify(result));
  if (result.outcome !== 'complete') {
    process.stderr.write(formatDiagnosticSummary(result) + '\n');
  }
  if (
    result.outcome === 'refused' ||
    result.outcome === 'withheld' ||
    result.outcome === 'close_uncertain'
  ) {
    process.exitCode = 1;
  }
} catch {
  const isUnsafe =
    process.env.JOBSCOUT_ENV === 'production' ||
    process.env.JOBSCOUT_PROVIDER_MODE !== 'offline';
  const reasonCode: ForegroundDiagnosticReasonCode = isUnsafe
    ? 'unsafe_input'
    : 'invalid_config';
  const fallback: ForegroundResult = {
    outcome: 'refused',
    publication: 'none',
    coverage: {
      observed: 0,
      freshAvailable: 0,
      freshUnavailable: 0,
      newlyRanked: 0,
      reused: 0,
      unranked: 0,
    },
    diagnostics: { reasonCode },
  };
  console.log(JSON.stringify(fallback));
  process.stderr.write(formatDiagnosticSummary(fallback) + '\n');
  process.exitCode = 1;
} finally {
  if (controller.signal.aborted) {
    process.exitCode = controller.signal.reason === 143 ? 143 : 130;
  }
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onTerminate);
}
