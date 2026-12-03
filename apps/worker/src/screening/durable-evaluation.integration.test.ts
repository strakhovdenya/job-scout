import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  canonicalIngestionJson,
  hashIngestionJson,
  prepareScreeningBasis,
  screeningInputSchema,
  type ModelScreeningResultV2,
  type ScreeningCharge,
  type ScreeningMeterWindow,
} from '@job-scout/core';
import {
  createScreeningRepository,
  type TransactionIo,
} from '@job-scout/firestore';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  runDurableScreeningEvaluation,
  scoreDurableScreeningEvaluation,
  type DurableScreeningCapability,
  type DurableScreeningCommand,
  type DurableScreeningEffects,
  type DurableScreeningRun,
} from './durable-evaluation.ts';
import {
  evaluationAdjudicationSchema,
  evaluationInputsSchema,
  evaluationLabelsSchema,
} from './evaluation-catalog-contracts.ts';
import { evaluationEmulator } from './test-fixtures/b1/evaluation-emulator.ts';
import { workerGroqListener } from './test-fixtures/b1/groq-listener.ts';

const oracleDigest =
  'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5';
const campaignId = 'held-out-groq-campaign';
const scopeId = 'controlled-synthetic-organization';
const ledgerGeneration = 'controlled-ledger-generation';
const profileSettings = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 12_288,
  maxCompletionTokens: 192,
};
const secretMarker = 'synthetic-controlled-credential';
const usage: ScreeningCharge = {
  requests: 1,
  inputTokens: 24,
  completionTokens: 18,
  combinedTokens: 42,
};

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function commandAllowance(requests: number): ScreeningCharge {
  return {
    requests,
    inputTokens: requests * profileSettings.maxInputTokens,
    completionTokens: requests * profileSettings.maxCompletionTokens,
    combinedTokens:
      requests *
      (profileSettings.maxInputTokens + profileSettings.maxCompletionTokens),
  };
}

function trace(run: DurableScreeningRun) {
  expect(run.kind).toBe('completed');
  if (run.kind !== 'completed') {
    throw new Error('Expected durable screening report');
  }
  return run.trace;
}

function reply(content: string | null, refusal: string | null = null) {
  return JSON.stringify({
    id: 'synthetic-controlled-result',
    object: 'chat.completion',
    created: 1,
    model: profileSettings.model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal },
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.combinedTokens,
    },
  });
}

function modelText(input: z.infer<typeof screeningInputSchema>): string {
  const segments = input.vacancy.segments;
  const segment =
    segments.find(({ field }) => field === 'description') ?? segments.at(0);
  if (!segment) {
    throw new Error('Frozen vacancy missing source evidence');
  }
  const quote = Array.from(segment.text).slice(0, 40).join('').trim();
  const decision: ModelScreeningResultV2 = {
    outcome: 'maybe',
    reasons: [
      {
        kind: 'uncertainty',
        directionId: null,
        summary: 'The exact scope of the described duties is uncertain.',
        evidence: [
          { field: segment.field, segmentId: segment.segmentId, quote },
        ],
      },
    ],
    technical: [],
    languages: [],
    eligibility: [],
  };
  return JSON.stringify(decision);
}

const physicalBody = z.looseObject({
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});

interface ReplyPlan {
  readonly caseId: string;
  readonly ordinal: number;
}

type ResponsePlan =
  'ok' | 'lose_response' | 'rate_limit' | 'permanent' | 'refusal' | 'invalid';

async function setup(
  plan: (context: ReplyPlan) => ResponsePlan = () => 'ok',
  openingRequests = 100,
) {
  const { target, db } = await evaluationEmulator();
  const inputs = evaluationInputsSchema.parse(fixture('held-out.inputs.json'));
  const profile = fixture('profile.json');
  const startUtc = Date.parse(inputs.asOf);
  const started = performance.now();
  let elapsed = 0;
  let commits = 0;
  let pendingTransactions = 0;
  const commitCountsAtStart: number[] = [];
  const witnessed: {
    caseId: string;
    ordinal: number;
    digest: string;
    charge: ScreeningCharge;
  }[] = [];
  const delayed: (() => void)[] = [];
  const io: TransactionIo = {
    async runTransaction(maxAttempts, operation) {
      expect(maxAttempts).toBeLessThanOrEqual(2);
      pendingTransactions += 1;
      try {
        const result = await db.runTransaction(operation, { maxAttempts });
        commits += 1;
        return result;
      } finally {
        pendingTransactions -= 1;
      }
    },
    readStep(ref) {
      return ref.get();
    },
  };
  const time = {
    now: () => performance.now() - started + elapsed,
    utcNow: () => startUtc + elapsed,
  };
  const repoControls = { ...time, io, signal: new AbortController().signal };
  const repository = createScreeningRepository(target, repoControls);
  onTestFinished(() => repository.dispose());
  const reader = createScreeningRepository(target, {
    ...time,
    signal: new AbortController().signal,
  });
  onTestFinished(() => reader.dispose());

  const meterBounds: Pick<ScreeningMeterWindow, 'id' | 'unit' | 'remaining'>[] =
    [
      { id: 'org-requests', unit: 'requests', remaining: openingRequests },
      { id: 'model-requests', unit: 'requests', remaining: openingRequests },
      {
        id: 'model-input',
        unit: 'inputTokens',
        remaining: openingRequests * 12_288,
      },
      {
        id: 'model-completion',
        unit: 'completionTokens',
        remaining: openingRequests * 192,
      },
      {
        id: 'org-tokens',
        unit: 'combinedTokens',
        remaining: openingRequests * 12_480,
      },
    ];
  expect(
    await repository.recoverAllowance({
      operationId: 'enroll-controlled-scope',
      allowance: {
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: startUtc,
        meters: meterBounds.map((meter) => ({
          ...meter,
          startsAtMs: startUtc,
          endsAtMs: startUtc + 900_000,
        })),
      },
      verify: () => Promise.resolve(true),
    }),
  ).toMatchObject({ kind: 'confirmed' });

  const caseByInput = new Map<string, string>();
  for (const entry of inputs.cases) {
    const basis = prepareScreeningBasis(profile, entry.vacancy);
    if (basis.kind !== 'ok') {
      throw new Error('Frozen campaign case refused before controlled run');
    }
    caseByInput.set(canonicalIngestionJson(basis.value.input), entry.caseId);
  }
  const server = await workerGroqListener(
    async ({ body, authorization, response }) => {
      expect(authorization).toMatch(
        /^Bearer synthetic-controlled-credential(?:-next)?$/,
      );
      const digest = createHash('sha256').update(body).digest('hex');
      const messages = physicalBody.parse(
        JSON.parse(body.toString('utf8')),
      ).messages;
      const user = messages.find(({ role }) => role === 'user');
      if (!user) {
        throw new Error('Physical request did not contain a user message');
      }
      const caseId = caseByInput.get(user.content);
      if (!caseId) {
        throw new Error('Physical request did not match a frozen case input');
      }
      const row = await reader.readCase({ campaignId, caseId });
      const attempt = row?.attempts.at(-1);
      if (attempt?.state !== 'authorized') {
        throw new Error(
          'Independent reader could not witness a committed authorization',
        );
      }
      expect(row?.identity.requestDigest).toBe(digest);
      expect(attempt.charge.requests).toBe(1);
      witnessed.push({
        caseId,
        ordinal: attempt.ordinal,
        digest,
        charge: attempt.charge,
      });
      const candidate = modelText(
        screeningInputSchema.parse(JSON.parse(user.content)),
      );
      const action = plan({ caseId, ordinal: attempt.ordinal });

      response.setHeader('content-type', 'application/json');
      switch (action) {
        case 'lose_response':
          delayed.push(() => response.end(reply(candidate)));
          response.destroy();
          return;
        case 'rate_limit':
          response.writeHead(429, { 'retry-after': '90' });
          response.end();
          return;
        case 'permanent':
          response.writeHead(401);
          response.end();
          return;
        case 'refusal':
          response.end(reply(null, 'SYNTHETIC_REFUSAL_PRIVATE_DETAIL'));
          return;
        case 'invalid':
          response.end(reply('SYNTHETIC_INVALID_RAW_PAYLOAD'));
          return;
        case 'ok':
          response.end(reply(candidate));
      }
    },
    () => {
      expect(pendingTransactions).toBe(0);
      commitCountsAtStart.push(commits);
    },
  );
  const command: DurableScreeningCommand = {
    target: 'evaluation',
    manifest: {
      datasetId: target.datasetId,
      campaignId,
      inputDigest: hashIngestionJson(inputs),
      labelManifestDigest: oracleDigest,
      profile: profileSettings,
    },
    logicalCommandId: 'logical-command-1',
    commandLimit: commandAllowance(100),
  };
  const capability: DurableScreeningCapability = {
    role: 'evaluation',
    mode: 'controlled_offline',
    freeOnly: true,
    validFromMs: startUtc - 1_000,
    expiresAtMs: startUtc + 600_000,
    campaignId,
    datasetId: target.datasetId,
    scopeId,
    ledgerGeneration,
    profile: profileSettings,
  };
  const readInputs = vi.fn(() => Promise.resolve({ profile, inputs }));
  const verifyTarget = vi.fn(() => Promise.resolve(target));
  const verifyCapability = vi.fn(() => Promise.resolve(capability));
  const loadCredential = vi.fn(() => Promise.resolve(secretMarker));
  const effects: DurableScreeningEffects = {
    ...repoControls,
    verifyTarget,
    verifyCapability,
    readInputs,
    loadCredential,
    offlineTransport: server.transport,
    wait(delayMs) {
      elapsed += delayMs;
      return Promise.resolve();
    },
  };

  function advance(ms: number) {
    elapsed += ms;
  }

  return {
    server,
    witnessed,
    commitCountsAtStart,
    delayed,
    inputs,
    command,
    capability,
    effects,
    loadCredential,
    readInputs,
    advance,
    reader,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it('admits only a current free capability and durable allowance', async () => {
  const {
    command,
    capability,
    effects,
    loadCredential,
    server,
    witnessed,
    commitCountsAtStart,
    reader,
  } = await setup(() => 'ok', 2);
  const noAuthority = [
    null,
    { ...capability, role: 'fixtures' },
    { ...capability, mode: 'live_integration' },
    { ...capability, freeOnly: false },
    { ...capability, expiresAtMs: capability.validFromMs + 1 },
    { ...capability, ledgerGeneration: 'old-ledger-generation' },
    { ...capability, datasetId: 'ce29c780-c3b8-4e84-b0ec-d29475b401e6' },
  ] as const;
  for (const proof of noAuthority) {
    expect(
      await runDurableScreeningEvaluation(command, {
        ...effects,
        verifyCapability: () => Promise.resolve(proof),
      }),
    ).toMatchObject({ kind: 'refused' });
    expect(loadCredential).not.toHaveBeenCalled();
    expect(server.starts).toHaveLength(0);
  }

  const limited = { ...command, commandLimit: commandAllowance(1) };
  const first = trace(await runDurableScreeningEvaluation(limited, effects));
  expect(first.metrics).toMatchObject({
    logicalCases: 60,
    accepted: 1,
    observedStarts: 1,
    possibleStarts: 1,
  });
  const otherCredential = vi.fn(() => Promise.resolve(secretMarker + '-next'));
  const secondKey = { ...effects, loadCredential: otherCredential };
  await runDurableScreeningEvaluation(limited, secondKey);
  expect(server.requests).toHaveLength(1);
  const second = trace(
    await runDurableScreeningEvaluation(
      { ...command, logicalCommandId: 'second-credential-command' },
      secondKey,
    ),
  );
  expect(second.metrics.accepted).toBe(2);
  expect(server.requests).toHaveLength(2);
  expect(
    server.requests.map(({ authorization }) => authorization),
  ).toStrictEqual([
    'Bearer ' + secretMarker,
    'Bearer ' + secretMarker + '-next',
  ]);
  expect(server.errors).toStrictEqual([]);
  expect(witnessed).toHaveLength(2);
  const [beforeFirst, beforeSecond] = commitCountsAtStart;
  expect(beforeFirst).toBeGreaterThan(0);
  expect(beforeSecond).toBeGreaterThan(beforeFirst ?? 0);
  const meters = (await reader.readAllowance(scopeId))?.meters;
  expect(meters?.find(({ id }) => id === 'org-requests')?.remaining).toBe(0);
  expect(meters?.find(({ id }) => id === 'model-requests')?.remaining).toBe(0);

  await runDurableScreeningEvaluation(
    { ...command, logicalCommandId: 'quota-already-exhausted' },
    secondKey,
  );
  expect(server.starts).toHaveLength(2);
  expect(
    first.cases
      .filter(({ accepted }) => accepted === null)
      .every(({ attempts }) => attempts.length === 0),
  ).toBe(true);
}, 60_000);

it('continues after a lost response with one bounded additional attempt', async () => {
  let firstCommand = true;
  let lostCase: string | undefined;
  let firstResponses = 0;
  const fixture = await setup(({ caseId }) => {
    if (firstCommand) {
      firstResponses += 1;
      if (firstResponses === 3) {
        lostCase = caseId;
        return 'lose_response';
      }
    }
    return 'ok';
  });
  const { command, effects, server, delayed, advance, witnessed } = fixture;

  const original = trace(
    await runDurableScreeningEvaluation(
      { ...command, commandLimit: commandAllowance(3) },
      effects,
    ),
  );
  expect(original.metrics).toMatchObject({ accepted: 2, observedStarts: 3 });
  expect(server.requests).toHaveLength(3);
  const lost = original.cases.find(
    ({ identity }) => identity.caseId === lostCase,
  );
  expect(lost?.attempts).toMatchObject([
    { ordinal: 1, settlement: { delivery: 'possible', usage: null } },
  ]);
  const initialCharge = witnessed.at(-1)?.charge;
  if (!initialCharge) {
    throw new Error('Expected witnessed bound for the lost attempt');
  }
  expect(original.metrics.conservative).toMatchObject(initialCharge);
  expect(original.metrics.known.combinedTokens).toBe(2 * usage.combinedTokens);
  const acceptedIds = original.cases
    .filter(({ accepted }) => accepted)
    .map(({ identity }) => identity.caseId);

  firstCommand = false;
  await runDurableScreeningEvaluation(
    { ...command, commandLimit: commandAllowance(3) },
    effects,
  );
  expect(server.starts).toHaveLength(3);

  advance(61_000);
  const next = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        logicalCommandId: 'logical-command-2',
        commandLimit: commandAllowance(4),
      },
      effects,
    ),
  );
  expect(next.metrics.accepted).toBeGreaterThan(2);
  const recovered = next.cases.find(
    ({ identity }) => identity.caseId === lostCase,
  );
  expect(recovered?.accepted?.outcome).toBe('maybe');
  expect(recovered?.attempts).toMatchObject([
    { ordinal: 1, settlement: { usage: null, delivery: 'possible' } },
    { ordinal: 2, settlement: { kind: 'accepted', usage } },
  ]);

  for (const prior of acceptedIds) {
    expect(witnessed.filter(({ caseId }) => caseId === prior)).toHaveLength(1);
    expect(
      next.cases.find(({ identity }) => identity.caseId === prior)?.accepted,
    ).toStrictEqual(
      original.cases.find(({ identity }) => identity.caseId === prior)
        ?.accepted,
    );
  }
  expect(delayed).toHaveLength(1);
  delayed[0]?.();
  expect(
    await fixture.reader.readCase({ campaignId, caseId: lostCase ?? '' }),
  ).toMatchObject({ accepted: recovered?.accepted });
  expect(server.errors).toStrictEqual([]);
}, 75_000);

it('keeps authorized counters across logical commands and defers the fourth lost attempt', async () => {
  let failingCase: string | undefined;
  const { command, effects, server, witnessed, advance } = await setup(
    ({ caseId }) => {
      failingCase ??= caseId;
      if (caseId === failingCase) {
        return 'lose_response';
      }
      return 'ok';
    },
  );
  const startsForCase = () =>
    witnessed.filter(({ caseId }) => caseId === failingCase);
  const first = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        commandLimit: commandAllowance(5),
      },
      effects,
    ),
  );
  expect(startsForCase().map(({ ordinal }) => ordinal)).toStrictEqual([1, 2]);
  expect(first.metrics.accepted).toBeGreaterThan(0);
  await runDurableScreeningEvaluation(
    {
      ...command,
      logicalCommandId: 'premature-command',
      commandLimit: commandAllowance(5),
    },
    effects,
  );
  expect(startsForCase()).toHaveLength(2);

  advance(61_000);
  const second = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        logicalCommandId: 'second-retry-command',
        commandLimit: commandAllowance(5),
      },
      effects,
    ),
  );
  expect(startsForCase().map(({ ordinal }) => ordinal)).toStrictEqual([
    1, 2, 3, 4,
  ]);
  const row = second.cases.find(
    ({ identity }) => identity.caseId === failingCase,
  );
  expect(row?.accepted).toBeNull();
  expect(
    row?.attempts.every(({ settlement }) => settlement?.usage === null),
  ).toBe(true);

  advance(61_000);
  await runDurableScreeningEvaluation(
    {
      ...command,
      logicalCommandId: 'no-fifth-attempt',
      commandLimit: commandAllowance(5),
    },
    effects,
  );
  expect(startsForCase()).toHaveLength(4);
  expect(server.errors).toStrictEqual([]);
}, 90_000);

it('preserves exact case identity and first-attempt evidence', async () => {
  let retryCase: string | undefined;
  let refusalCase: string | undefined;
  let invalidCase: string | undefined;
  const { command, effects, inputs, server, witnessed, advance } = await setup(
    ({ caseId, ordinal }) => {
      retryCase ??= caseId;
      if (caseId === retryCase) {
        if (ordinal === 1) {
          return 'lose_response';
        }
        return 'ok';
      }
      refusalCase ??= caseId;
      if (caseId === refusalCase) {
        return 'refusal';
      }
      invalidCase ??= caseId;
      if (caseId === invalidCase) {
        return 'invalid';
      }
      return 'ok';
    },
  );
  const first = trace(await runDurableScreeningEvaluation(command, effects));
  expect(first.labelManifestDigest).toBe(oracleDigest);
  expect(
    new Set(first.cases.map(({ identity }) => identity.caseId)),
  ).toStrictEqual(new Set(inputs.cases.map(({ caseId }) => caseId)));
  expect(first.cases).toHaveLength(60);
  expect(first.metrics).toMatchObject({
    logicalCases: 60,
    observedStarts: 61,
    possibleStarts: 61,
    additionalAttempts: 1,
    accepted: 58,
    incomplete: 2,
  });
  expect(first.metrics).not.toHaveProperty('scriptStarts');
  const row = first.cases.find(({ identity }) => identity.caseId === retryCase);
  expect(row?.accepted?.outcome).toBe('maybe');
  expect(row?.attempts).toMatchObject([
    { settlement: { kind: 'retryable', rawOutcome: null, usage: null } },
    { settlement: { kind: 'accepted', rawOutcome: 'maybe', usage } },
  ]);
  expect(
    first.cases.find(({ identity }) => identity.caseId === refusalCase)
      ?.attempts,
  ).toMatchObject([{ settlement: { kind: 'refused', usage } }]);
  expect(
    first.cases.find(({ identity }) => identity.caseId === invalidCase)
      ?.attempts,
  ).toMatchObject([{ settlement: { kind: 'permanent', usage } }]);

  // Reference rows are read only after the controlled execution is complete.
  const labels = evaluationLabelsSchema.parse(fixture('held-out.labels.json'));
  const adjudication = evaluationAdjudicationSchema.parse(
    fixture('held-out.adjudication.json'),
  );
  const referenceDigest = hashIngestionJson([labels, adjudication]);
  const beforeScoring = structuredClone(first);
  expect(
    scoreDurableScreeningEvaluation(first, labels, adjudication),
  ).toMatchObject({
    kind: 'scored',
    raw: { unknown: 3, maybe: 57 },
    rawDenominator: 60,
    validatedResponses: 58,
    accepted: 58,
  });
  expect(hashIngestionJson([labels, adjudication])).toBe(referenceDigest);
  expect(first).toStrictEqual(beforeScoring);
  expect(
    scoreDurableScreeningEvaluation(
      {
        ...first,
        labelManifestDigest: hashIngestionJson('wrong-reference-manifest'),
      },
      labels,
      adjudication,
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(JSON.stringify(first)).not.toContain(
    'SYNTHETIC_REFUSAL_PRIVATE_DETAIL',
  );
  expect(JSON.stringify(first)).not.toContain('SYNTHETIC_INVALID_RAW_PAYLOAD');

  advance(61_000);
  const unchanged = {
    ...command,
    logicalCommandId: 'inspect-current-campaign',
  };
  const replay = trace(await runDurableScreeningEvaluation(unchanged, effects));
  expect(replay.metrics.accepted).toBe(58);
  expect(server.starts).toHaveLength(61);
  const { manifest } = unchanged;
  for (const changed of [
    { ...manifest, campaignId: 'foreign-campaign' },
    { ...manifest, inputDigest: hashIngestionJson(['changed-frozen-input']) },
    { ...manifest, profile: { ...profileSettings, maxCompletionTokens: 193 } },
  ]) {
    expect(
      await runDurableScreeningEvaluation(
        { ...unchanged, manifest: changed },
        effects,
      ),
    ).toMatchObject({ kind: 'refused' });
  }
  expect(server.starts).toHaveLength(61);
  expect(witnessed).toHaveLength(61);
  expect(server.errors).toStrictEqual([]);
}, 120_000);

it('persists rate-limit cooldown across restart and never retries permanent authorization', async () => {
  let rateCase: string | undefined;
  let permanentCase: string | undefined;
  const { command, effects, server, witnessed, advance } = await setup(
    ({ caseId, ordinal }) => {
      rateCase ??= caseId;
      if (rateCase === caseId) {
        if (ordinal === 1) {
          return 'rate_limit';
        }
        return 'ok';
      }
      permanentCase ??= caseId;
      if (permanentCase === caseId) {
        return 'permanent';
      }
      return 'ok';
    },
  );

  trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        commandLimit: commandAllowance(4),
      },
      effects,
    ),
  );
  expect(server.starts).toHaveLength(1);
  advance(61_000);
  await runDurableScreeningEvaluation(
    {
      ...command,
      logicalCommandId: 'cooldown-not-over',
      commandLimit: commandAllowance(4),
    },
    effects,
  );
  expect(server.starts).toHaveLength(1);
  advance(30_000);
  const after = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        logicalCommandId: 'cooldown-cleared',
        commandLimit: commandAllowance(4),
      },
      effects,
    ),
  );
  expect(
    after.cases.find(({ identity }) => identity.caseId === rateCase)?.attempts,
  ).toHaveLength(2);
  expect(
    after.cases.find(({ identity }) => identity.caseId === permanentCase)
      ?.attempts,
  ).toHaveLength(1);
  advance(61_000);
  await runDurableScreeningEvaluation(
    {
      ...command,
      logicalCommandId: 'no-auth-retry',
      commandLimit: commandAllowance(4),
    },
    effects,
  );
  expect(
    witnessed.filter(({ caseId }) => caseId === permanentCase),
  ).toHaveLength(1);
  expect(server.errors).toStrictEqual([]);
}, 90_000);
