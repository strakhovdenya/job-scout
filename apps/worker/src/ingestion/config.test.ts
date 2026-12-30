import { loadRuntimeConfig } from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { runIngestionCli } from './cli.ts';
import { resolveSourceSettings } from './config.ts';
import { recordFixtureCli } from './test-fixtures/jobicy-feed/cli.ts';
import {
  fixtureEnv,
  fixturePolicy,
  fixtureSettings,
  observedAt,
  policyRevision,
} from './test-fixtures/jobicy-feed/settings.ts';

const snapshot = {
  filters: fixtureSettings.filters,
  budgets: fixtureSettings.budgets,
  policy: {
    references: [
      'https://jobicy.com/terms-and-conditions',
      'https://jobicy.com/jobs-rss-feed',
    ] as const,
    verifiedOn: fixturePolicy.verifiedOn,
    validUntil: fixturePolicy.validUntil,
    scope: 'private_local',
    collect: 'allowed',
    status: 'allowed',
    store: 'allowed',
    display: 'allowed',
    measure: 'allowed',
    export: 'blocked',
    ai: 'blocked',
    retention: 'jobicy_pilot',
    retainNonIdentifyingAggregates: false,
  },
};

const offline = loadRuntimeConfig(fixtureEnv);
const liveSources = loadRuntimeConfig({
  ...fixtureEnv,
  JOBSCOUT_PROVIDER_MODE: 'live_sources',
});
const liveIntegration = loadRuntimeConfig({
  ...fixtureEnv,
  JOBSCOUT_PROVIDER_MODE: 'live_integration',
});

it('returns the exact fixture-ready DTO for an enabled offline policy', () => {
  const decision = resolveSourceSettings({
    runtime: offline,
    source: 'jobicy',
    settings: fixtureSettings,
    now: observedAt,
  });

  expect(decision).toStrictEqual({
    kind: 'fixture_ready',
    source: 'jobicy',
    mode: 'offline',
    enabled: true,
    policyState: 'allowed',
    policyRevision,
    blockReason: null,
    settings: fixtureSettings,
    snapshot,
  });
});

const refusals = [
  {
    name: 'invalid settings',
    runtime: offline,
    settings: { ...fixtureSettings, privateInput: 'unvalidated-sentinel' },
    reason: 'invalid_settings',
  },
  {
    name: 'disabled source',
    runtime: offline,
    settings: { ...fixtureSettings, enabled: false },
    reason: 'source_disabled',
  },
  {
    name: 'missing policy',
    runtime: offline,
    settings: { ...fixtureSettings, policy: null },
    reason: 'policy_missing',
  },
  {
    name: 'expired policy',
    runtime: offline,
    settings: {
      ...fixtureSettings,
      policy: { ...fixturePolicy, validUntil: observedAt },
    },
    reason: 'policy_expired',
  },
  {
    name: 'blocked policy',
    runtime: offline,
    settings: {
      ...fixtureSettings,
      policy: { ...fixturePolicy, measure: 'blocked' },
    },
    reason: 'policy_blocked',
  },
  {
    name: 'unresolved policy',
    runtime: offline,
    settings: {
      ...fixtureSettings,
      policy: { ...fixturePolicy, store: 'unresolved' },
    },
    reason: 'policy_unresolved',
  },
  {
    name: 'live sources',
    runtime: liveSources,
    settings: fixtureSettings,
    reason: 'live_mode_blocked',
  },
  {
    name: 'live integration',
    runtime: liveIntegration,
    settings: fixtureSettings,
    reason: 'live_mode_blocked',
  },
] as const;

it('blocks invalid unresolved disabled and live settings', () => {
  for (const { name, runtime, settings, reason } of refusals) {
    const decision = resolveSourceSettings({
      runtime,
      source: 'jobicy',
      settings,
      now: observedAt,
    });

    expect(decision.blockReason, name).toBe(reason);
  }
});

it.each(refusals)(
  'makes zero config and preview attempts for $name',
  async ({ runtime, settings, reason }) => {
    const cli = recordFixtureCli({
      env: { ...fixtureEnv, JOBSCOUT_PROVIDER_MODE: runtime.providerMode },
      readSourceSettings: () => Promise.resolve(settings),
    });

    await runIngestionCli(['config'], cli.deps);
    expect(cli.output.join('\n')).toContain(reason);
    expect(cli.output.join('\n')).not.toContain('unvalidated-sentinel');
    expect(cli.attempt).not.toHaveBeenCalled();

    expect(
      await runIngestionCli(['preview', '--source', 'jobicy'], cli.deps),
    ).not.toBe(0);
    expect(cli.attempt).not.toHaveBeenCalled();
  },
);

it.each([
  { source: 'jobicy', settings: undefined, reason: 'invalid_settings' },
  {
    source: 'jobicy',
    settings: { ...fixtureSettings, source: 'himalayas' },
    reason: 'invalid_settings',
  },
  {
    source: 'himalayas',
    settings: { ...fixtureSettings, privateInput: true },
    reason: 'invalid_settings',
  },
] as const)(
  'reports exact unavailable nulls for $source / $reason',
  ({ source, settings, reason }) => {
    const decision = resolveSourceSettings({
      runtime: liveSources,
      source,
      settings,
      now: observedAt,
    });

    expect(decision).toStrictEqual({
      kind: 'unavailable',
      source,
      mode: 'live_sources',
      enabled: null,
      policyState: null,
      policyRevision: null,
      blockReason: reason,
      settings: null,
      snapshot: null,
    });
  },
);

it('keeps policy state independent when disabled settings overlap a missing policy and live mode', () => {
  const settings = { ...fixtureSettings, enabled: false, policy: null };

  const decision = resolveSourceSettings({
    runtime: liveIntegration,
    source: 'jobicy',
    settings,
    now: observedAt,
  });

  expect(decision).toStrictEqual({
    kind: 'blocked',
    source: 'jobicy',
    mode: 'live_integration',
    enabled: false,
    policyState: 'missing',
    policyRevision: null,
    blockReason: 'source_disabled',
    settings,
    snapshot: { ...snapshot, policy: null },
  });
});

it.each([
  {
    policy: {
      ...fixturePolicy,
      collect: 'blocked',
      status: 'unresolved',
      validUntil: observedAt,
    },
    state: 'expired',
    reason: 'policy_expired',
    projected: {
      collect: 'blocked',
      status: 'unresolved',
      validUntil: observedAt,
    },
  },
  {
    policy: { ...fixturePolicy, collect: 'unresolved', status: 'blocked' },
    state: 'blocked',
    reason: 'policy_blocked',
    projected: { collect: 'unresolved', status: 'blocked' },
  },
  {
    policy: { ...fixturePolicy, display: 'unresolved' },
    state: 'unresolved',
    reason: 'policy_unresolved',
    projected: { display: 'unresolved' },
  },
] as const)(
  'preserves the $state policy and projects its decisions ahead of live mode',
  ({ policy, state, reason, projected }) => {
    const settings = { ...fixtureSettings, policy };
    const decision = resolveSourceSettings({
      runtime: liveSources,
      source: 'jobicy',
      settings,
      now: observedAt,
    });

    expect(decision).toStrictEqual({
      kind: 'blocked',
      source: 'jobicy',
      mode: 'live_sources',
      enabled: true,
      policyState: state,
      policyRevision,
      blockReason: reason,
      settings,
      snapshot: { ...snapshot, policy: { ...snapshot.policy, ...projected } },
    });
  },
);

it('allows policy one millisecond before expiration', () => {
  const decision = resolveSourceSettings({
    runtime: offline,
    source: 'jobicy',
    settings: {
      ...fixtureSettings,
      policy: { ...fixturePolicy, validUntil: '2026-11-30T10:00:00.001Z' },
    },
    now: observedAt,
  });

  expect(decision.kind).toBe('fixture_ready');
});

it.each(['collect', 'status', 'store', 'display', 'measure'] as const)(
  'classifies %s decisions separately from export and AI',
  (operation) => {
    const input = {
      runtime: offline,
      source: 'jobicy',
      now: observedAt,
    } as const;
    const blocked = resolveSourceSettings({
      ...input,
      settings: {
        ...fixtureSettings,
        policy: { ...fixturePolicy, [operation]: 'blocked' },
      },
    });
    const unresolved = resolveSourceSettings({
      ...input,
      settings: {
        ...fixtureSettings,
        policy: { ...fixturePolicy, [operation]: 'unresolved' },
      },
    });

    expect(blocked).toMatchObject({
      kind: 'blocked',
      policyState: 'blocked',
      blockReason: 'policy_blocked',
    });
    expect(unresolved).toMatchObject({
      kind: 'blocked',
      policyState: 'unresolved',
      blockReason: 'policy_unresolved',
    });
  },
);

it('accepts lower traversal budgets without reducing the fixed provider profile', () => {
  const budgets = {
    ...fixtureSettings.budgets,
    maxPages: 1,
    maxRecords: 25,
    maxFeedAttempts: 2,
    maxStatusAttempts: 4,
    maxAttempts: 6,
    maxRetainedRecords: 101,
  };

  const decision = resolveSourceSettings({
    runtime: offline,
    source: 'jobicy',
    settings: { ...fixtureSettings, budgets },
    now: observedAt,
  });

  expect(decision).toMatchObject({
    kind: 'fixture_ready',
    snapshot: { filters: snapshot.filters, budgets },
  });
});

it('shows a safe fixture config projection without attempting any request', async () => {
  const cli = recordFixtureCli();
  expect(await runIngestionCli(['config'], cli.deps)).toBe(0);
  const output = cli.output.join('\n');

  for (const value of [
    'fixtures',
    'fixture_ready',
    'jobicy',
    'offline',
    policyRevision,
    'germany,europe,anywhere',
    'engineering',
    fixturePolicy.verifiedOn,
    fixturePolicy.validUntil,
    'private_local',
    'jobicy_pilot',
    'retainNonIdentifyingAggregates',
    'blockReason',
    ...Object.keys(fixtureSettings.budgets),
  ]) {
    expect(output).toContain(value);
  }
  const [terms, apiReference] = snapshot.policy.references;
  expect(output).toContain(terms);
  expect(output).toContain(apiReference);
  expect(output.indexOf(terms)).toBeLessThan(output.indexOf(apiReference));
  for (const value of [
    'private-query',
    'private-fragment',
    fixtureEnv.GOOGLE_CLOUD_PROJECT,
    fixtureEnv.FIRESTORE_EMULATOR_HOST,
    fixtureSettings.feedEndpoint,
    fixtureSettings.statusEndpoint,
  ]) {
    expect(output).not.toContain(value);
  }
  expect(output).not.toMatch(/"settings"\s*:/);
  expect(cli.attempt).not.toHaveBeenCalled();
});

it('shows the same sanitized snapshot fields while a valid policy blocks execution', async () => {
  const settings = {
    ...fixtureSettings,
    policy: { ...fixturePolicy, status: 'blocked' },
  };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve(settings),
  });

  await runIngestionCli(['config'], cli.deps);
  const output = cli.output.join('\n');

  for (const value of [
    'fixtures',
    'policy_blocked',
    policyRevision,
    fixturePolicy.verifiedOn,
    fixturePolicy.validUntil,
    'https://jobicy.com/terms-and-conditions',
    'germany,europe,anywhere',
    'maxStatusAttempts',
  ]) {
    expect(output).toContain(value);
  }
  expect(output).not.toContain('private-query');
  expect(output).not.toContain('private-fragment');
  expect(cli.attempt).not.toHaveBeenCalled();
});

it('does not expose the raw settings reader error or private path', async () => {
  const readSourceSettings = () =>
    Promise.reject(
      new Error('private-fixture-directory/settings.json: raw-synthetic-error'),
    );
  const cli = recordFixtureCli({ readSourceSettings });

  expect(await runIngestionCli(['config'], cli.deps)).not.toBe(0);

  const output = cli.output.join('\n');
  expect(output).not.toContain('private-fixture-directory');
  expect(output).not.toContain('raw-synthetic-error');
  expect(cli.attempt).not.toHaveBeenCalled();
});

it('renders configuration labels without executable terminal controls', async () => {
  const settings = {
    ...fixtureSettings,
    policy: { ...fixturePolicy, revision: 'synthetic\u001B[31m-policy' },
  };
  const cli = recordFixtureCli({
    readSourceSettings: () => Promise.resolve(settings),
  });

  await runIngestionCli(['config'], cli.deps);

  expect(cli.output.join('\n')).not.toContain('\u001B');
  expect(cli.attempt).not.toHaveBeenCalled();
});

it.each([
  { args: ['preview', '--source', 'unknown-source'], env: fixtureEnv },
  {
    args: ['config'],
    env: { ...fixtureEnv, JOBSCOUT_ENV: 'invalid-runtime-sentinel' },
  },
])(
  'rejects invalid args or runtime before reading settings ($args)',
  async ({ args, env }) => {
    const readSourceSettings = vi.fn().mockResolvedValue(fixtureSettings);
    const cli = recordFixtureCli({ env, readSourceSettings });

    expect(await runIngestionCli(args, cli.deps)).not.toBe(0);
    expect(readSourceSettings).not.toHaveBeenCalled();
    expect(cli.attempt).not.toHaveBeenCalled();
    expect(cli.output.join('\n')).not.toContain('invalid-runtime-sentinel');
  },
);

it('refuses himalayas preview with mismatched jobicy settings and zero attempts', async () => {
  const cli = recordFixtureCli();

  expect(
    await runIngestionCli(['preview', '--source', 'himalayas'], cli.deps),
  ).not.toBe(0);
  expect(cli.output.join('\n')).toContain('invalid_settings');
  expect(cli.attempt).not.toHaveBeenCalled();
});

it('resolves enabled greenhouse settings and blocks expired policy', () => {
  const greenhousePolicy = {
    source: 'greenhouse',
    revision: 'greenhouse-fixture-v1',
    references: [
      'https://developers.greenhouse.io/job-board.html?ref=private-query',
      'https://www.greenhouse.com/legal#private-fragment',
    ],
    verifiedOn: '2026-11-29',
    validUntil: '2026-12-07T10:00:00.000Z',
    scope: 'private_local',
    collect: 'allowed',
    status: 'allowed',
    store: 'allowed',
    display: 'allowed',
    measure: 'allowed',
    export: 'blocked',
    ai: 'blocked',
    attribution: { name: 'Greenhouse', url: 'https://www.greenhouse.com/' },
    retention: 'greenhouse_curated',
    retainNonIdentifyingAggregates: false,
  } as const;

  const greenhouseSettings = {
    source: 'greenhouse',
    enabled: true,
    policy: greenhousePolicy,
    hostname: 'boards-api.greenhouse.io',
    feedEndpoint: 'https://boards-api.greenhouse.io/v1/boards',
    filters: {
      boards: ['acmecloud'],
      departmentIncludeKeywords: ['engineering'],
    },
    budgets: {
      maxPages: 1,
      maxRecords: 100,
      maxFeedAttempts: 2,
      maxStatusAttempts: 0,
      maxAttempts: 2,
      maxFeedBodyBytes: 4_194_304,
      maxStatusBodyBytes: 0,
      maxFeedBytes: 16_777_216,
      maxStatusBytes: 0,
      maxBytes: 16_777_216,
      maxElapsedMs: 360_000,
      feedElapsedMs: 300_000,
      attemptTimeoutMs: 15_000,
      minRequestSpacingMs: 1_000,
      maxRetainedRecords: 2_800,
      confirmationIntervalMs: 86_400_000,
      maxRetries: 1,
    },
  } as const;

  const ready = resolveSourceSettings({
    runtime: offline,
    source: 'greenhouse',
    settings: greenhouseSettings,
    now: observedAt,
  });

  expect(ready).toStrictEqual({
    kind: 'fixture_ready',
    source: 'greenhouse',
    mode: 'offline',
    enabled: true,
    policyState: 'allowed',
    policyRevision: greenhousePolicy.revision,
    blockReason: null,
    settings: greenhouseSettings,
    snapshot: {
      filters: greenhouseSettings.filters,
      budgets: greenhouseSettings.budgets,
      policy: {
        references: [
          'https://developers.greenhouse.io/job-board.html',
          'https://www.greenhouse.com/legal',
        ],
        verifiedOn: greenhousePolicy.verifiedOn,
        validUntil: greenhousePolicy.validUntil,
        scope: 'private_local',
        collect: 'allowed',
        status: 'allowed',
        store: 'allowed',
        display: 'allowed',
        measure: 'allowed',
        export: 'blocked',
        ai: 'blocked',
        retention: 'greenhouse_curated',
        retainNonIdentifyingAggregates: false,
      },
    },
  });

  const expired = resolveSourceSettings({
    runtime: offline,
    source: 'greenhouse',
    settings: {
      ...greenhouseSettings,
      policy: { ...greenhousePolicy, validUntil: observedAt },
    },
    now: observedAt,
  });
  expect(expired).toMatchObject({
    kind: 'blocked',
    source: 'greenhouse',
    policyState: 'expired',
    blockReason: 'policy_expired',
  });

  const missingPolicy = resolveSourceSettings({
    runtime: offline,
    source: 'greenhouse',
    settings: { ...greenhouseSettings, policy: null },
    now: observedAt,
  });
  expect(missingPolicy).toMatchObject({
    kind: 'blocked',
    source: 'greenhouse',
    policyState: 'missing',
    policyRevision: null,
    blockReason: 'policy_missing',
  });

  const disabled = resolveSourceSettings({
    runtime: offline,
    source: 'greenhouse',
    settings: { ...greenhouseSettings, enabled: false },
    now: observedAt,
  });
  expect(disabled).toMatchObject({
    kind: 'blocked',
    source: 'greenhouse',
    enabled: false,
    blockReason: 'source_disabled',
  });

  const invalid = resolveSourceSettings({
    runtime: offline,
    source: 'greenhouse',
    settings: {
      ...greenhouseSettings,
      filters: { boards: ['acmecloud', 'acmecloud'] },
    },
    now: observedAt,
  });
  expect(invalid).toStrictEqual({
    kind: 'unavailable',
    source: 'greenhouse',
    mode: 'offline',
    enabled: null,
    policyState: null,
    policyRevision: null,
    blockReason: 'invalid_settings',
    settings: null,
    snapshot: null,
  });
});
