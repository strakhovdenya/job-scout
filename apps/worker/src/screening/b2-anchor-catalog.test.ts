import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildScreeningRequestV3,
  decodeScreeningResponseV3,
} from '@job-scout/agent';
import {
  emptyScreeningCharge,
  hashIngestionJson,
  loadRuntimeConfig,
  prepareScreeningBasis,
  prepareScreeningContextV3,
} from '@job-scout/core';
import type {
  ScreeningGroupV3,
  ScreeningWorkIdentityV3,
  ScreeningWorkRowV3,
} from '@job-scout/firestore';
import type * as FirestoreModule from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  admittedInputs,
  commandV3Schema,
  durableCampaignDigestV3,
  frozenProfile,
  pinnedCohorts,
} from './durable/admission.ts';
import { runEvaluationCli } from './durable/cli.ts';
import type * as ExecuteModule from './durable/execute.ts';
import type {
  DurableEvaluationAdjudicationV3,
  DurableScreeningCommand,
  DurableScreeningCommandV3,
  DurableScreeningEffects,
  DurableScreeningTraceV3,
} from './durable/contracts.ts';
import { scoreDurableScreeningEvaluationV3 } from './durable/scoring-v3.ts';
import { loadDurableScreeningInputs } from './evaluate-catalog.ts';
import {
  evaluationInputsSchema,
  evaluationLabelsSchema,
  type EvaluationInputsV1,
} from './evaluation-catalog-contracts.ts';
import { accepted, profile } from './test-fixtures/v3/cohort.ts';

const effects = vi.hoisted(() => ({
  verifyTarget: vi.fn<DurableScreeningEffects['verifyTarget']>(),
  loadCredential: vi.fn<DurableScreeningEffects['loadCredential']>(),
  readInputs: vi.fn<DurableScreeningEffects['readInputs']>(),
}));
const { repositoryFactory } = vi.hoisted(() => ({
  repositoryFactory: vi.fn(),
}));

vi.mock('./durable/execute.ts', async (original) => {
  const { executeDurableScreening } = await original<typeof ExecuteModule>();
  return {
    executeDurableScreening(
      command: DurableScreeningCommand,
      cliEffects: DurableScreeningEffects,
    ) {
      effects.readInputs.mockImplementation(cliEffects.readInputs);
      return executeDurableScreening(command, {
        ...cliEffects,
        ...effects,
        now: () => 0,
        utcNow: () => utc,
      });
    },
  };
});

vi.mock('@job-scout/firestore', async (original) => ({
  ...(await original<typeof FirestoreModule>()),
  createScreeningRepository: repositoryFactory,
}));

const utc = Date.UTC(2026, 11, 12, 12);
const version = { schemaVersion: 3 } as const;
const catalogIds = ['tune-b2-a', 'tune-b2-b', 'tune-b2-c'];
const reversePair = ['tune-b2-b', 'tune-b2-a'];
const filenames = {
  inputs: 'tuning.b2-anchors-v1.inputs.json',
  labels: 'tuning.b2-anchors-v1.labels.json',
};
const manifest = {
  ...version,
  cohort: 'tuning',
  groupSize: 2,
  orderedCaseIds: reversePair,
  datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
  campaignId: 'synthetic-b2-anchor-test',
  inputDigest:
    '55acc3518095fa482de7333ee2c1ce97851e40aa1a90204f38179a52e788858f',
  labelManifestDigest:
    'c3aaa4240aa2c43c4b4d239bf2ec5a30a55ec390cf795388f61091eb34ecfd16',
  profile: {
    model: 'openai/gpt-oss-20b',
    maxInputTokens: 4_000,
    maxCompletionTokens: 1_200,
  },
} as const;
const charge = {
  requests: 1,
  inputTokens: 4_000,
  completionTokens: 1_200,
  combinedTokens: 5_200,
};
const command: DurableScreeningCommandV3 = {
  target: 'evaluation',
  logicalCommandId: 'synthetic-b2-command',
  manifest,
  commandLimit: charge,
};
const scopeId = 'synthetic-b2-catalog-scope';
const ledgerGeneration = 'synthetic-catalog-ledger';

function fixture(name: string) {
  return new URL('../../../../fixtures/screening/' + name, import.meta.url);
}

function document(name: string): unknown {
  return JSON.parse(readFileSync(fixture(name), 'utf8'));
}

function anchorInputs() {
  return evaluationInputsSchema.parse(document(filenames.inputs));
}

function recordCatalogWork() {
  const rows = new Map<string, ScreeningWorkRowV3>();
  const claimAndReserve = vi.fn((_claim: { group: ScreeningGroupV3 }) =>
    Promise.resolve({ kind: 'refused', reason: 'quota_exhausted' } as const),
  );
  const registerWork = vi.fn(
    ({ identity }: { identity: ScreeningWorkIdentityV3 }) => {
      rows.set(identity.caseId, {
        identity,
        participations: [],
        accepted: null,
        nextEligibleAtMs: null,
        commandEligibleAtMs: utc,
      });
      return Promise.resolve({ kind: 'confirmed' } as const);
    },
  );
  const meters = (['requests', 'combinedTokens'] as const).map((unit) => ({
    id: unit,
    unit,
    remaining: 0,
    startsAtMs: utc,
    endsAtMs: utc + 60_000,
  }));
  // The CLI reaches reservation without opening a store or starting transport.
  repositoryFactory.mockReturnValue({
    readAllowance: () =>
      Promise.resolve({
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: utc,
        meters,
      }),
    acquire: () =>
      Promise.resolve({
        kind: 'confirmed',
        value: {
          token: 'test-owner',
          generation: 1,
          logicalCommandId: command.logicalCommandId,
          expiresAtMs: 480_000,
          commandDeadlineMs: 420_000,
        },
      }),
    readCase: ({ caseId }: { caseId: string }) =>
      Promise.resolve(rows.get(caseId) ?? null),
    registerWork,
    claimAndReserve,
    close: () => Promise.resolve({ kind: 'confirmed' }),
    dispose: () => Promise.resolve(),
  });
  return { registerWork, claimAndReserve };
}

async function sourceCommand() {
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(0);
  onTestFinished(() => {
    monotonic.mockRestore();
  });
  const root = await mkdtemp(join(tmpdir(), 'jobscout-b2-catalog-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalog = join(root, 'fixtures', 'screening');
  await mkdir(catalog, { recursive: true });
  for (const name of ['profile.json', filenames.inputs]) {
    await copyFile(fixture(name), join(catalog, name));
  }
  const tls = z
    .object({ syntheticCaDer: z.string() })
    .parse(
      JSON.parse(
        readFileSync(
          new URL(
            '../../../../packages/agent/src/test-fixtures/b1/synthetic-tls.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    );
  const ca = new X509Certificate(Buffer.from(tls.syntheticCaDer, 'base64'));
  const path = join(root, 'command.json');
  const env = {
    JOBSCOUT_ENV: 'test',
    JOBSCOUT_PROVIDER_MODE: 'offline',
    GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
  };
  const store = {
    processId: '42',
    volumeId: 'a'.repeat(64),
    hubPort: 4401,
    continuity: 'current',
  } as const;
  effects.loadCredential
    .mockClear()
    .mockRejectedValue(new Error('Unexpected credential read'));
  effects.readInputs.mockClear();
  effects.verifyTarget.mockResolvedValue({
    role: 'evaluation',
    datasetId: manifest.datasetId,
    config: loadRuntimeConfig(env),
    store: { ...store, hubUrl: 'http://127.0.0.1:4401' },
  });
  async function run(selected: DurableScreeningCommandV3['manifest']) {
    await writeFile(
      path,
      JSON.stringify({
        command: { ...command, manifest: selected },
        store,
        catalogRoot: root,
        capability: {
          ...version,
          role: 'evaluation',
          mode: 'controlled_offline',
          freeOnly: true,
          datasetId: selected.datasetId,
          campaignId: selected.campaignId,
          campaignDigest: durableCampaignDigestV3(selected),
          scopeId,
          ledgerGeneration,
          profile: selected.profile,
          validFromMs: utc,
          expiresAtMs: utc + 60_000,
        },
        transport: { port: 4443, ca: ca.toString() },
      }),
    );
    return runEvaluationCli(
      ['--target', 'evaluation', '--manifest', path],
      env,
      new AbortController().signal,
    );
  }
  return { catalog, run };
}

it('matches the approved anchor file bytes and canonical digests', () => {
  const inputs = anchorInputs();
  const labels = evaluationLabelsSchema.parse(document(filenames.labels));
  const hashFile = (name: string) =>
    createHash('sha256')
      .update(readFileSync(fixture(name)))
      .digest('hex');
  expect(hashFile(filenames.inputs)).toBe(
    'b7e163ccce313deb31add10c4dfcc8aa1d22d4522bbb2e07e415e067ab482afa',
  );
  expect(hashFile(filenames.labels)).toBe(
    'c42aa8575852975cd88b0092061aa6bf2c7d461b6c2581fa9f79569e6dd5c830',
  );
  expect(hashIngestionJson(inputs)).toBe(manifest.inputDigest);
  expect(hashIngestionJson(labels)).toBe(manifest.labelManifestDigest);
  expect(inputs.cases.map(({ caseId }) => caseId)).toEqual(catalogIds);
  expect(labels.cases.map(({ caseId }) => caseId)).toEqual(catalogIds);
});

it('loads only verified anchors in the requested order', async () => {
  const source = await sourceCommand();
  expect((await readdir(source.catalog)).sort()).toEqual([
    'profile.json',
    filenames.inputs,
  ]);
  for (const selection of [
    manifest,
    { ...manifest, groupSize: 1 as const, orderedCaseIds: ['tune-b2-c'] },
  ]) {
    const { registerWork, claimAndReserve } = recordCatalogWork();
    const expected = selection.orderedCaseIds;
    await expect.soft(source.run(selection)).resolves.toMatchObject({
      kind: 'completed',
      trace: {
        revision: 'b2-anchors-v1',
        cases: expected.map((caseId) => ({ caseId })),
        attempts: [],
      },
    });
    expect
      .soft(registerWork.mock.calls.map(([{ identity }]) => identity.caseId))
      .toEqual(expected);
    const groups = claimAndReserve.mock.calls.map(([{ group }]) =>
      group.members.map(({ identity, position, localId }) => ({
        caseId: identity.caseId,
        position,
        localId,
      })),
    );
    expect.soft(groups).toEqual([
      expected.map((caseId, position) => ({
        caseId,
        position,
        localId: 'p' + String(position + 1),
      })),
    ]);
  }
  expect(effects.loadCredential).not.toHaveBeenCalled();
});

it('refuses unpinned catalogs and invalid anchor selections', async () => {
  const { inputs: oldInputs, labels: oldLabels } = pinnedCohorts.tuning;
  const invalidCases = {
    'mixed label digest': { ...manifest, labelManifestDigest: oldLabels },
    'mixed input digest': { ...manifest, inputDigest: oldInputs },
    'unknown digest pair': {
      ...manifest,
      inputDigest: 'a'.repeat(64),
      labelManifestDigest: 'b'.repeat(64),
    },
    'missing selection': { ...manifest, orderedCaseIds: undefined },
    'unknown case ID': {
      ...manifest,
      orderedCaseIds: ['tune-b2-b', 'synthetic-unknown'],
    },
    'duplicate case IDs': {
      ...manifest,
      orderedCaseIds: ['tune-b2-a', 'tune-b2-a'],
    },
    'group size mismatch': { ...manifest, groupSize: 1 },
  };
  for (const [scenario, rejected] of Object.entries(invalidCases)) {
    expect(
      commandV3Schema.safeParse({ ...command, manifest: rejected }).success,
      scenario,
    ).toBe(false);
  }

  const source = await sourceCommand();
  const { registerWork, claimAndReserve } = recordCatalogWork();
  const inputs = anchorInputs();
  const contentChanged = {
    ...inputs,
    cases: inputs.cases.map((row) =>
      row.caseId === 'tune-b2-a'
        ? {
            ...row,
            vacancy: {
              ...row.vacancy,
              observation: {
                ...row.vacancy.observation,
                content: {
                  ...row.vacancy.observation.content,
                  title: 'Synthetic changed title',
                },
              },
            },
          }
        : row,
    ),
  };
  for (const [scenario, invalid] of [
    ['changed case content', contentChanged],
    [
      'two cases remaining after removal',
      { ...inputs, cases: inputs.cases.slice(0, 2) },
    ],
  ] as const) {
    expect(evaluationInputsSchema.safeParse(invalid).success, scenario).toBe(
      true,
    );
    await writeFile(
      join(source.catalog, filenames.inputs),
      JSON.stringify(invalid),
    );
    effects.readInputs.mockClear();
    const result = await source
      .run(manifest)
      .catch(() => ({ kind: 'refused' }));
    expect(result, scenario).toMatchObject({
      kind: 'refused',
    });
    expect.soft(effects.readInputs, scenario).toHaveBeenCalledOnce();
    expect(registerWork, scenario).not.toHaveBeenCalled();
    expect(claimAndReserve, scenario).not.toHaveBeenCalled();
    expect(effects.loadCredential, scenario).not.toHaveBeenCalled();
  }
});

it('preserves historical tuning and held-out manifest admission', async () => {
  const { orderedCaseIds: _, ...unselected } = manifest;
  const signal = new AbortController().signal;
  const now = () => 0;
  for (const cohort of ['tuning', 'held-out'] as const) {
    const pin = pinnedCohorts[cohort];
    const original = evaluationInputsSchema.parse(
      document(cohort + '.inputs.json'),
    );
    const historical = {
      ...unselected,
      cohort,
      inputDigest: pin.inputs,
      labelManifestDigest: pin.labels,
    };
    const loader = {
      signal,
      now,
      utcNow: () => utc,
      verifyTarget: () => Promise.resolve(null),
      verifyCapability: () => Promise.resolve(null),
      loadCredential: () =>
        Promise.reject(new Error('Unexpected credential read')),
      wait: () => Promise.resolve(),
      readInputs: () =>
        loadDurableScreeningInputs(cohort, {
          signal,
          monotonicNow: now,
          executionDeadlineMs: 1_000,
        }),
    };
    const caseIds = original.cases.map(({ caseId }) => caseId);
    expect(caseIds).toHaveLength(pin.size);
    expect(
      commandV3Schema.safeParse({ ...command, manifest: historical }).success,
    ).toBe(true);
    const loaded = await admittedInputs(loader, 1_000, historical);
    expect(loaded?.inputs.cases.map(({ caseId }) => caseId)).toEqual(caseIds);
    const selected = {
      ...historical,
      orderedCaseIds: caseIds.slice(0, 3).reverse(),
    };
    expect(
      commandV3Schema.safeParse({ ...command, manifest: selected }).success,
    ).toBe(cohort === 'tuning');
    if (cohort === 'tuning') {
      const subset = await admittedInputs(loader, 1_000, selected);
      expect(subset?.inputs.cases.map(({ caseId }) => caseId)).toEqual(
        selected.orderedCaseIds,
      );
    }
  }
});

function checkedPair(inputs: EvaluationInputsV1) {
  const campaignDigest = durableCampaignDigestV3(manifest);
  const ordered = reversePair.map((caseId) => {
    const row = inputs.cases.find((entry) => entry.caseId === caseId);
    if (!row) {
      throw new Error('Missing selected anchor ' + caseId);
    }
    return accepted(prepareScreeningBasis(profile, row.vacancy));
  });
  const context = accepted(prepareScreeningContextV3(profile, ordered));
  const request = accepted(buildScreeningRequestV3(context, manifest.profile));
  const observation = decodeScreeningResponseV3(
    request,
    JSON.stringify({
      results: [
        {
          id: 'p1',
          outcome: 'maybe',
          links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-1'] }],
          conditionRefs: [],
          critical: [],
          technical: [],
        },
        {
          id: 'p2',
          outcome: 'worth_exploring',
          links: [
            {
              relation: 'supports',
              profileRefs: ['direction:backend'],
              refs: ['d-1'],
            },
          ],
          conditionRefs: [],
          critical: [],
          technical: [],
        },
      ],
    }),
  );
  const attemptId = hashIngestionJson('synthetic-anchor-pair');
  const logicalCommandId = command.logicalCommandId;
  const cases: DurableScreeningTraceV3['cases'] = ordered.map(
    ({ identity: basis }, position) => {
      const caseId = reversePair[position];
      const seen = observation.observations[position];
      if (!caseId || !seen || seen.validation?.kind !== 'ok') {
        throw new Error(
          'Expected checked decision at position ' + String(position),
        );
      }
      return {
        caseId,
        disposition: 'accepted',
        work: {
          identity: {
            ...version,
            caseId,
            campaignId: manifest.campaignId,
            campaignDigest,
            caseDigest: basis.inputHash,
            basis,
          },
          accepted: {
            ...version,
            attemptId,
            position,
            decision: seen.validation.value,
          },
          participations: [
            {
              attemptId,
              position,
              localId: seen.id,
              ordinal: 1,
              logicalCommandId,
              disposition: 'accepted',
              observation: seen,
            },
          ],
          nextEligibleAtMs: null,
        },
      };
    },
  );
  const members = cases.map(({ work }, position) => {
    if (!work?.accepted) {
      throw new Error('Missing generating attempt member');
    }
    return {
      identity: work.identity,
      position,
      localId: work.accepted.decision.id,
    };
  });
  const exact = {
    requests: 1,
    inputTokens: 300,
    completionTokens: 70,
    combinedTokens: 370,
  };
  const evidence = {
    kind: 'reliable',
    exact,
    lowerBound: {},
    unrepresentable: [],
  } as const;
  const trace: DurableScreeningTraceV3 = {
    ...version,
    mode: 'controlled_offline',
    manifest,
    campaignDigest,
    revision: inputs.revision,
    cases,
    attempts: [
      {
        identity: {
          ...version,
          attemptId,
          group: {
            members,
            requestDigest: request.requestHash,
            captureDigest: request.captureHash,
            bodyDigest: request.bodyHash,
          },
        },
        logicalCommandId,
        state: 'settled',
        charge,
        receipt: {
          ...version,
          delivery: 'responded',
          observedStart: true,
          completion: 'evidenced',
          envelope: 'attributable',
          disposition: 'completed',
          metering: evidence,
        },
        metering: {
          ...evidence,
          reservation: charge,
          effectiveDebit: exact,
          uncertainLiability: emptyScreeningCharge,
        },
      },
    ],
  };
  const first = members[0];
  if (!first) {
    throw new Error('Missing first member for independent adjudication');
  }
  const adjudication: DurableEvaluationAdjudicationV3 = {
    ...version,
    campaignDigest,
    cases: [
      {
        caseId: first.identity.caseId,
        basis: first.identity.basis,
        omissions: [],
        observations: [
          {
            attemptId,
            position: 0,
            criticalFacts: [],
            technical: [],
            links: [{ index: 0, verdict: 'supported' }],
          },
        ],
      },
    ],
  };
  return { trace, adjudication };
}

it('scores an ordered anchor trace with matching references only', () => {
  const { trace, adjudication } = checkedPair(anchorInputs());
  const labels = evaluationLabelsSchema.parse(document(filenames.labels));
  expect(
    trace.attempts[0]?.identity.group.members.map(({ identity, position }) => [
      identity.caseId,
      position,
    ]),
  ).toEqual([
    ['tune-b2-b', 0],
    ['tune-b2-a', 1],
  ]);
  expect(hashIngestionJson(profile)).toBe(frozenProfile);
  const score = scoreDurableScreeningEvaluationV3(trace, labels, adjudication);
  expect.soft(score).toMatchObject({
    kind: 'scored',
    quality: {
      counts: {
        attempts: 1,
        expectedParticipants: 2,
        groundedParticipants: 2,
        unresolved: 0,
      },
      metrics: {
        finalAcceptance: { numerator: 2, denominator: 2 },
        semanticSupport: { numerator: 1, denominator: 2 },
      },
    },
  });
  const historical = evaluationLabelsSchema.parse(
    document('tuning.labels.json'),
  );
  const changedLabels = {
    ...labels,
    cases: labels.cases.map((item) =>
      item.kind === 'decision' && item.caseId === 'tune-b2-c'
        ? { ...item, outcome: 'maybe' as const }
        : item,
    ),
  };
  for (const wrongLabels of [
    historical,
    changedLabels,
    { ...labels, cases: labels.cases.slice(0, 2) },
  ]) {
    expect(
      scoreDurableScreeningEvaluationV3(trace, wrongLabels, adjudication),
    ).toMatchObject({ kind: 'refused' });
  }
  const [row] = adjudication.cases;
  const opinion = row?.observations[0];
  if (!row || !opinion) {
    throw new Error('Missing independent anchor adjudication');
  }
  for (const wrongOpinion of [
    { ...opinion, position: 1 },
    { ...opinion, attemptId: hashIngestionJson('unrelated-attempt') },
  ]) {
    expect(
      scoreDurableScreeningEvaluationV3(trace, labels, {
        ...adjudication,
        cases: [{ ...row, observations: [wrongOpinion] }],
      }),
    ).toMatchObject({ kind: 'refused' });
  }
});
