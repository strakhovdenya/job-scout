import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  buildScreeningRequestV3,
  createScreeningAgent,
  prepareGroqScreeningAttemptV3,
  runGroqScreeningAttemptV3,
  screeningInstructionVersionV2,
  type GroqScreeningControlsV3,
} from '@job-scout/agent';
import {
  candidateProfileSchema,
  hashIngestionJson,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  screeningInputSchema,
  validateScreeningDecisionV3,
  type ScreeningCharge,
} from '@job-scout/core';
import {
  createScreeningRepository,
  type ScreeningMutation,
} from '@job-scout/firestore';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  runDurableScreeningEvaluation,
  type DurableScreeningCapability,
  type DurableScreeningCapabilityV3,
  type DurableScreeningCommand,
  type DurableScreeningCommandV3,
  type DurableScreeningRunV3,
} from './durable-evaluation.ts';
import {
  evaluationInputsSchema,
  evaluationLabelsSchema,
} from './evaluation-catalog-contracts.ts';
import { evaluationEmulator } from './test-fixtures/b1/evaluation-emulator.ts';
import { workerGroqListener } from './test-fixtures/b1/groq-listener.ts';
import { accepted } from './test-fixtures/v3/cohort.ts';

const syntheticCredential = 'synthetic-v3-controlled-credential';
const scopeId = 'synthetic-v3-evaluation-scope';
const ledgerGeneration = 'synthetic-v3-evaluation-ledger';
const profile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 5_000,
  maxCompletionTokens: 300,
};
const opening: ScreeningCharge = {
  requests: 12,
  inputTokens: 60_000,
  completionTokens: 3_600,
  combinedTokens: 63_600,
};
const knownUsage = {
  requests: 1,
  inputTokens: 250,
  completionTokens: 50,
  combinedTokens: 300,
};
const reservation = {
  requests: 1,
  inputTokens: 5_000,
  completionTokens: 300,
  combinedTokens: 5_300,
};
const metering = {
  prompt_tokens: 250,
  completion_tokens: 50,
  total_tokens: 300,
};
const b1LabelDigest =
  'bed9458a2dd454e589e94e0d5016ad9d2703b6bc680e48a056db277535d2a3c5';
const version = { schemaVersion: 3 } as const;
const instructionVersion = 'early-m3-screening-v3.2';
const messages = z.looseObject({
  messages: z.tuple([
    z.strictObject({ role: z.literal('system'), content: z.string() }),
    z.strictObject({ role: z.literal('user'), content: z.string() }),
  ]),
});
const checkedProviderBody = messages.extend({
  model: z.literal('openai/gpt-oss-20b'),
  stream: z.literal(false),
  n: z.literal(1),
  temperature: z.literal(0.6),
  top_p: z.literal(1),
  reasoning_effort: z.literal('low'),
  include_reasoning: z.literal(false),
  max_completion_tokens: z.literal(300),
  response_format: z.strictObject({
    type: z.literal('json_schema'),
    json_schema: z.strictObject({
      name: z.literal('screening_v3'),
      strict: z.literal(true),
      schema: z.object({ additionalProperties: z.literal(false) }),
    }),
  }),
});
const checkedGroup = z.looseObject({
  vacancies: z
    .array(
      z.looseObject({
        id: z.string(),
        segments: z.array(
          z.object({
            field: z.string(),
            segmentId: z.string(),
            text: z.string(),
          }),
        ),
      }),
    )
    .min(1)
    .max(2),
});

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function digest(body: string | Buffer) {
  return createHash('sha256').update(body).digest('hex');
}

function response(
  content: string | null,
  usage = metering,
  refusal: string | null = null,
) {
  return JSON.stringify({
    id: 'synthetic-controlled-completion',
    object: 'chat.completion',
    model: profile.model,
    created: 1,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal },
      },
    ],
    usage,
  });
}

function member(id: string) {
  return {
    id,
    outcome: 'maybe',
    links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-1'] }],
    conditionRefs: [],
    critical: [],
    technical: [],
  };
}

function catalogDecision(id: string, title: string) {
  if (title === 'Frontend Engineer') {
    return {
      ...member(id),
      outcome: 'worth_exploring',
      links: [
        {
          relation: 'supports',
          profileRefs: ['direction:frontend'],
          refs: ['d-1'],
        },
      ],
    };
  }
  if (title === 'Software team associate') {
    return {
      ...member(id),
      links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-2'] }],
    };
  }
  throw new Error('Unexpected title in the exact singleton/pair test');
}

function members(body: Buffer) {
  const parsed = checkedProviderBody.parse(JSON.parse(body.toString('utf8')));
  return checkedGroup.parse(JSON.parse(parsed.messages[1].content)).vacancies;
}

function trace(result: DurableScreeningRunV3) {
  expect(result.kind).toBe('completed');
  if (result.kind !== 'completed') {
    throw new Error('Expected the versioned durable evaluation trace');
  }
  return result.trace;
}

function confirmed<T>(result: ScreeningMutation<T>): T {
  expect(result.kind).toBe('confirmed');
  if (result.kind !== 'confirmed') {
    throw new Error('Expected the checked continuation mutation');
  }
  return result.value;
}

async function setup(
  server: Awaited<ReturnType<typeof workerGroqListener>>,
  cohort: 'held-out' | 'tuning' = 'tuning',
  requests = opening.requests,
) {
  const { target, db } = await evaluationEmulator();
  const inputs = evaluationInputsSchema.parse(fixture(cohort + '.inputs.json'));
  const candidate = candidateProfileSchema.parse(fixture('profile.json'));
  const labelDigest = hashIngestionJson(
    evaluationLabelsSchema.parse(fixture(cohort + '.labels.json')),
  );
  const utc = Date.parse(inputs.asOf);
  let elapsed = 0;
  const controls = {
    now: () => elapsed,
    utcNow: () => utc + elapsed,
    signal: new AbortController().signal,
  };
  const repository = createScreeningRepository(target, controls);
  onTestFinished(() => repository.dispose());
  const counts = [
    { id: 'parent-requests', unit: 'requests', remaining: requests },
    { id: 'model-input', unit: 'inputTokens', remaining: opening.inputTokens },
    {
      id: 'model-generation',
      unit: 'completionTokens',
      remaining: opening.completionTokens,
    },
    {
      id: 'parent-combined',
      unit: 'combinedTokens',
      remaining: opening.combinedTokens,
    },
  ] as const;
  expect(
    await repository.recoverAllowance({
      operationId: 'enroll-v3-evaluation',
      allowance: {
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: utc,
        meters: counts.map((meter) => ({
          ...meter,
          startsAtMs: utc,
          endsAtMs: utc + 900_000,
        })),
      },
      verify: () => Promise.resolve(true),
    }),
  ).toMatchObject({ kind: 'confirmed' });
  const capability: DurableScreeningCapability = {
    role: 'evaluation',
    mode: 'controlled_offline',
    freeOnly: true,
    validFromMs: utc - 1_000,
    expiresAtMs: utc + 600_000,
    campaignId: 'historical-b1',
    datasetId: target.datasetId,
    scopeId,
    ledgerGeneration,
    profile,
  };
  const historical: DurableScreeningCommand = {
    target: 'evaluation',
    logicalCommandId: 'historical-b1-command',
    commandLimit: opening,
    manifest: {
      campaignId: 'historical-b1',
      datasetId: target.datasetId,
      profile,
      labelManifestDigest: b1LabelDigest,
      inputDigest: hashIngestionJson(inputs),
    },
  };
  const readInputs = vi.fn(() =>
    Promise.resolve({ profile: candidate, inputs }),
  );
  const loadCredential = vi.fn(() => Promise.resolve(syntheticCredential));
  const effects = {
    ...controls,
    readInputs,
    loadCredential,
    verifyTarget: () => Promise.resolve(target),
    verifyCapability: () => Promise.resolve(capability),
    offlineTransport: server.transport,
    wait(delayMs: number) {
      elapsed += delayMs;
      return Promise.resolve();
    },
  };
  function campaign(
    campaignId: string,
    groupSize: 1 | 2,
    orderedCaseIds?: readonly string[],
  ) {
    const command: DurableScreeningCommandV3 = {
      ...historical,
      logicalCommandId: campaignId + '-command',
      manifest: {
        ...historical.manifest,
        ...version,
        campaignId,
        groupSize,
        cohort,
        labelManifestDigest: labelDigest,
        ...(orderedCaseIds === undefined ? {} : { orderedCaseIds }),
      },
    };
    const permit: DurableScreeningCapabilityV3 = {
      ...capability,
      ...version,
      campaignId,
      campaignDigest: hashIngestionJson([
        'b1-controlled-evaluation-v1',
        command.manifest,
        instructionVersion,
      ]),
    };
    return {
      command,
      permit,
      controls: { ...effects, verifyCapability: () => Promise.resolve(permit) },
    };
  }
  return {
    db,
    target,
    repository,
    effects,
    historical,
    campaign,
    inputs,
    candidate,
    loadCredential,
    advance(ms: number) {
      elapsed += ms;
    },
  };
}

function firstTwo(inputs: z.output<typeof evaluationInputsSchema>) {
  const [first, second] = inputs.cases;
  if (!first || !second) {
    throw new Error('Expected an ordered pair in the pinned catalog');
  }
  return [first, second] as const;
}

function catalogOrder(body: Buffer) {
  return members(body).map(({ id, segments }) => ({
    id,
    title: segments.find(({ field }) => field === 'title')?.text,
  }));
}

function historicalDecision(body: Buffer) {
  const {
    messages: [, user],
  } = messages.parse(JSON.parse(body.toString('utf8')));
  const item = screeningInputSchema.parse(JSON.parse(user.content));
  const description = item.vacancy.segments.find(
    ({ field }) => field === 'description',
  );
  if (!description) {
    throw new Error('Expected an exact description from the pinned input');
  }
  return JSON.stringify({
    outcome: 'maybe',
    reasons: [
      {
        kind: 'uncertainty',
        directionId: null,
        summary: 'The exact scope of the described duties is uncertain.',
        evidence: [
          {
            field: description.field,
            segmentId: description.segmentId,
            quote: Array.from(description.text).slice(0, 40).join('').trim(),
          },
        ],
      },
    ],
    technical: [],
    languages: [],
    eligibility: [],
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('sends one exact POST per admitted singleton or ordered pair', async () => {
  const server = await workerGroqListener(
    ({ response: reply, body }) => {
      const results = catalogOrder(body)
        .map(({ id, title }) => catalogDecision(id, title ?? ''))
        .reverse();
      reply.setHeader('content-type', 'application/json');
      reply.end(response(JSON.stringify({ results })));
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server);
  const [first, second] = firstTwo(env.inputs);
  for (const [name, cases, size] of [
    ['singleton', [first], 1],
    ['pair', [first, second], 2],
    ['reverse-pair', [second, first], 2],
  ] as const) {
    const { command, controls } = env.campaign(
      name,
      size,
      cases.map(({ caseId }) => caseId),
    );
    const bases = cases.map(({ vacancy }) =>
      accepted(prepareScreeningBasis(env.candidate, vacancy)),
    );
    const context = accepted(prepareScreeningContextV3(env.candidate, bases));
    const expectedDecisions = cases.map(({ caseId }, position) => {
      const basis = bases[position];
      if (!basis) {
        throw new Error('Expected the independently admitted case basis');
      }
      const ref = caseId === 'tune-react' ? 'd-1' : 'd-2';
      const quote =
        caseId === 'tune-react'
          ? 'Build React views for scheduling inspections.'
          : 'The team supports React but your duties are unspecified.';
      const outcome = caseId === 'tune-react' ? 'worth_exploring' : 'maybe';
      const id = 'p' + String(position + 1);
      expect(
        validateScreeningDecisionV3(
          context,
          catalogDecision(
            id,
            cases[position]?.vacancy.observation.content.title ?? '',
          ),
        ),
      ).toMatchObject({
        kind: 'ok',
        value: {
          outcome,
          basis: basis.identity,
          links: [{ evidence: [{ ref, quote }] }],
        },
      });
      return {
        caseId,
        disposition: 'accepted',
        work: {
          identity: { basis: basis.identity },
          accepted: {
            position,
            decision: {
              id,
              outcome,
              basis: basis.identity,
              links: [{ evidence: [{ ref, quote }] }],
            },
          },
        },
      };
    });
    const count = server.requests.length;
    const run = trace(await runDurableScreeningEvaluation(command, controls));
    expect(server.errors).toEqual([]);
    expect(server.requests).toHaveLength(count + 1);
    expect(server.starts).toHaveLength(count + 1);
    const observed = server.requests.at(-1);
    if (!observed) {
      throw new Error(
        'Expected one request observed by controlled HTTPS listener',
      );
    }
    expect(observed.authorization).toBe('Bearer ' + syntheticCredential);
    expect(catalogOrder(observed.body)).toEqual(
      cases.map(({ vacancy }, index) => ({
        id: 'p' + String(index + 1),
        title: vacancy.observation.content.title,
      })),
    );
    const v3a = accepted(buildScreeningRequestV3(context, profile));
    expect(server.starts.at(-1)).toMatchObject({
      method: 'POST',
      origin: 'https://api.groq.com',
      path: '/openai/v1/chat/completions',
      address: '127.0.0.1',
      bodySha256: digest(observed.body),
      bodyBytes: observed.body.length,
    });
    expect(digest(observed.body)).toBe(v3a.bodyHash);
    expect(run.attempts).toMatchObject([
      {
        charge: reservation,
        identity: {
          group: {
            requestDigest: v3a.requestHash,
            bodyDigest: digest(observed.body),
            captureDigest: v3a.captureHash,
          },
        },
        metering: { effectiveDebit: knownUsage },
      },
    ]);
    expect(run.cases).toMatchObject(expectedDecisions);
    env.advance(1_000);
  }
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(3);
  const [singleton, pair, reverse] = server.requests;
  expect(pair?.body.equals(singleton?.body ?? Buffer.alloc(0))).toBe(false);
  expect(reverse?.body.equals(pair?.body ?? Buffer.alloc(0))).toBe(false);
}, 60_000);

it('does not start a modified preparation or an expired one-use permit', async () => {
  const server = await workerGroqListener(
    ({ response: reply }) => {
      reply.end(response(JSON.stringify({ results: [member('p1')] })));
      return Promise.resolve();
    },
    () => undefined,
  );
  const candidate = candidateProfileSchema.parse(fixture('profile.json'));
  const [first, second] = firstTwo(
    evaluationInputsSchema.parse(fixture('tuning.inputs.json')),
  );
  const bases = [first, second].map(({ vacancy }) =>
    accepted(prepareScreeningBasis(candidate, vacancy)),
  );
  const singletonContext = accepted(
    prepareScreeningContextV3(candidate, bases.slice(0, 1)),
  );
  const single = accepted(
    prepareGroqScreeningAttemptV3(singletonContext, profile),
  );
  const reversed = accepted(
    prepareGroqScreeningAttemptV3(
      accepted(prepareScreeningContextV3(candidate, bases.toReversed())),
      profile,
    ),
  );
  const signal = new AbortController().signal;
  const controls = {
    signal,
    credential: syntheticCredential,
    offlineTransport: server.transport,
    now: () => 10,
    executionDeadlineMs: 1_000,
    cleanupDeadlineMs: 1_500,
  };
  const authorizeCurrent: GroqScreeningControlsV3['authorizeAndStart'] = (
    start,
  ) => {
    const permit = { signal, expiresAtMs: 900, isCurrent: () => true };
    if (start(permit)) {
      expect(start(permit)).toBe(false);
    }
    return Promise.resolve();
  };
  expect(
    await runGroqScreeningAttemptV3(
      {
        ...single,
        request: { ...reversed.request },
      },
      { ...controls, authorizeAndStart: authorizeCurrent },
    ),
  ).toMatchObject({ receipt: { delivery: 'unsent', observedStart: false } });
  expect(server.requests).toEqual([]);
  expect(server.starts).toEqual([]);
  expect(
    await runGroqScreeningAttemptV3(single, {
      ...controls,
      authorizeAndStart(start) {
        expect(start({ signal, expiresAtMs: 9, isCurrent: () => true })).toBe(
          false,
        );
        return Promise.resolve();
      },
    }),
  ).toMatchObject({
    receipt: { delivery: 'unsent', observedStart: false },
  });
  expect(server.requests).toEqual([]);
  expect(server.starts).toEqual([]);
  const fresh = accepted(
    prepareGroqScreeningAttemptV3(singletonContext, profile),
  );
  const valid = await runGroqScreeningAttemptV3(fresh, {
    ...controls,
    authorizeAndStart(start) {
      const permit = { signal, expiresAtMs: 900, isCurrent: () => true };
      expect(start(permit)).toBe(true);
      expect(start(permit)).toBe(false);
      return Promise.resolve();
    },
  });
  expect(valid.receipt).toMatchObject({
    delivery: 'responded',
    observedStart: true,
  });
  expect(server.requests).toHaveLength(1);
  expect(server.starts).toHaveLength(1);
});

it('settles attributable siblings and preserves exact continuation', async () => {
  const plans = ['missing', 'invalid', 'unsafe'];
  const server = await workerGroqListener(
    ({ response: reply }) => {
      const plan = plans.shift();
      const known = member('p2');
      const peer = {
        ...known,
        id: plan === 'unsafe' ? 'unexpected-id' : known.id,
        links:
          plan === 'invalid' ? [{ relation: 'unrecognized' }] : known.links,
      };
      const results =
        plan === 'missing' ? [member('p1')] : [member('p1'), peer];
      reply.end(response(JSON.stringify({ results })));
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server);
  const [first, second] = firstTwo(env.inputs);
  const bases = [first, second].map(({ vacancy }) =>
    accepted(prepareScreeningBasis(env.candidate, vacancy)),
  );
  const context = accepted(prepareScreeningContextV3(env.candidate, bases));
  const validation = validateScreeningDecisionV3(context, member('p1'));
  if (validation.kind !== 'ok') {
    throw new Error('Expected the attributable sibling fixture to validate');
  }
  for (const [scenario, sibling, peer] of [
    ['missing', 'accepted', 'missing'],
    ['invalid', 'accepted', 'invalid'],
    ['unsafe', 'unresolved', 'unsafe'],
  ] as const) {
    const { command, controls } = env.campaign(scenario, 2, [
      first.caseId,
      second.caseId,
    ]);
    const before = server.requests.length;
    const openingBalance = await env.repository.readAllowance(scopeId);
    const executed = trace(
      await runDurableScreeningEvaluation(command, controls),
    );
    expect(executed.attempts).toHaveLength(1);
    expect(executed.cases).toMatchObject([
      { caseId: first.caseId, disposition: sibling },
      {
        caseId: second.caseId,
        work: { accepted: null, participations: [{ disposition: peer }] },
      },
    ]);
    expect(server.requests).toHaveLength(before + 1);
    const [attempt] = executed.attempts;
    const sent = server.requests[before];
    if (!attempt || !sent || !openingBalance) {
      throw new Error(
        'Expected one checked physical attempt and its opening allowance',
      );
    }
    const [left, right] = await Promise.all(
      [first, second].map(({ caseId }) =>
        env.repository.readCase({
          ...version,
          campaignId: command.manifest.campaignId,
          caseId,
        }),
      ),
    );
    expect([left, right]).toEqual(executed.cases.map(({ work }) => work));
    const attemptId = attempt.identity.attemptId;
    expect(left).toMatchObject({
      identity: { caseId: first.caseId, basis: bases[0]?.identity },
      accepted:
        scenario === 'unsafe'
          ? null
          : { attemptId, position: 0, decision: validation.value },
      participations: [{ attemptId, position: 0, localId: 'p1', ordinal: 1 }],
    });
    expect(right).toMatchObject({
      identity: { caseId: second.caseId, basis: bases[1]?.identity },
      accepted: null,
      participations: [
        {
          attemptId,
          position: 1,
          localId: 'p2',
          ordinal: 1,
          disposition: peer,
        },
      ],
    });
    if (scenario === 'unsafe') {
      expect(
        left?.participations[0]?.observation?.rawOutcome ?? null,
      ).toBeNull();
      expect(
        right?.participations[0]?.observation?.rawOutcome ?? null,
      ).toBeNull();
    }
    const persisted = await env.repository.readAttempt(attempt.identity);
    expect(persisted).toEqual(attempt);
    expect(persisted).toMatchObject({
      state: 'settled',
      identity: { group: { bodyDigest: digest(sent.body) } },
      receipt: {
        delivery: 'responded',
        observedStart: true,
        completion: 'evidenced',
        envelope: scenario === 'unsafe' ? 'unsafe' : 'attributable',
      },
      metering: { exact: knownUsage, effectiveDebit: knownUsage },
    });
    const settledBalance = await env.repository.readAllowance(scopeId);
    expect(settledBalance?.meters).toEqual(
      openingBalance.meters.map((meter) => ({
        ...meter,
        remaining: meter.remaining - knownUsage[meter.unit],
      })),
    );
    env.advance(60_001);
    const replay = trace(
      await runDurableScreeningEvaluation(
        {
          ...command,
          logicalCommandId: scenario + '-readback',
        },
        controls,
      ),
    );
    expect(replay.cases).toEqual(executed.cases);
    expect(replay.attempts).toEqual(executed.attempts);
    expect(await env.repository.readAllowance(scopeId)).toEqual(settledBalance);
    expect(server.requests).toHaveLength(before + 1);
    if (scenario === 'missing') {
      await env.db.collection('screeningAttempts').doc(attemptId).delete();
      const broken = trace(
        await runDurableScreeningEvaluation(
          {
            ...command,
            logicalCommandId: 'missing-generating-proof',
          },
          controls,
        ),
      );
      expect(
        broken.cases.find(({ caseId }) => caseId === first.caseId)?.disposition,
      ).not.toBe('accepted');
      expect(server.requests).toHaveLength(before + 1);
    }
  }
  expect(server.errors).toEqual([]);
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(2);
}, 60_000);

it('continues a lost pair with eligible work and excludes an accepted exact case', async () => {
  const server = await workerGroqListener(
    ({ body, response: reply }) => {
      if (server.requests.length === 1) {
        reply.destroy();
      } else {
        reply.end(
          response(
            JSON.stringify({
              results: members(body).map(({ id }) => member(id)),
            }),
          ),
        );
      }
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server);
  const [a, b, c] = env.inputs.cases;
  if (!a || !b || !c) {
    throw new Error('Expected three distinct pinned tuning cases');
  }
  const { command, permit, controls } = env.campaign(
    'continued-composition',
    2,
    [a.caseId, b.caseId, c.caseId],
  );
  const oneRequest = { ...opening, requests: 1 };
  const first = trace(
    await runDurableScreeningEvaluation(
      { ...command, commandLimit: oneRequest },
      controls,
    ),
  );
  const [original, originalPeer] = first.cases.map(({ work }) => work);
  const [lost] = first.attempts;
  expect(
    server.requests.map(({ body }) =>
      catalogOrder(body).map(({ title }) => title),
    ),
  ).toEqual([
    [a.vacancy.observation.content.title, b.vacancy.observation.content.title],
  ]);
  expect(first.attempts).toHaveLength(1);
  expect(lost?.receipt).toMatchObject({
    delivery: 'possible',
    completion: 'unproven',
    observedStart: true,
  });
  if (!original || !originalPeer || !lost) {
    throw new Error(
      'Expected both exact registered cases and their lost physical receipt',
    );
  }
  expect(original.accepted).toBeNull();
  expect(originalPeer.accepted).toBeNull();
  expect(originalPeer.participations).toMatchObject([
    { ordinal: 1, position: 1, attemptId: lost.identity.attemptId },
  ]);

  // Isolate one individually eligible retry through the same checked repository
  // and Agent seams. The original lost delivery supplies the retry opportunity.
  env.advance(60_001);
  const { repository } = env;
  const lease = confirmed(
    await repository.acquire({
      operationId: 'isolation-acquire',
      ownerToken: 'isolation-owner',
      logicalCommandId: 'isolation-command',
      commandLimit: oneRequest,
    }),
  );
  const basis = accepted(prepareScreeningBasis(env.candidate, a.vacancy));
  expect(original.identity.basis).toEqual(basis.identity);
  const singleton = accepted(
    prepareGroqScreeningAttemptV3(
      accepted(prepareScreeningContextV3(env.candidate, [basis])),
      profile,
    ),
  );
  const group = {
    members: [{ identity: original.identity, localId: 'p1', position: 0 }],
    requestDigest: singleton.capture.requestHash,
    bodyDigest: singleton.capture.bodyHash,
    captureDigest: singleton.capture.captureHash,
  };
  const provisional = confirmed(
    await repository.claimAndReserve({
      ...version,
      lease,
      group,
      scopeId,
      ledgerGeneration,
      charge: singleton.charge,
      operationId: 'isolation-claim',
    }),
  );
  const attemptId = provisional.attemptId;
  if (!attemptId) {
    throw new Error('Expected an exact authorized retry attempt ID');
  }
  const isolated = { ...version, attemptId, group };
  const authority = { ...isolated, lease, scopeId, ledgerGeneration };
  const executionDeadlineMs = controls.now() + 10_000;
  const run = await runGroqScreeningAttemptV3(singleton, {
    signal: controls.signal,
    now: controls.now,
    executionDeadlineMs,
    cleanupDeadlineMs: executionDeadlineMs + 500,
    credential: await controls.loadCredential(),
    offlineTransport: server.transport,
    async authorizeAndStart(start) {
      confirmed(
        await repository.markDispatchAuthorized({
          ...isolated,
          lease,
          operationId: 'isolation-authorize',
        }),
      );
      const current = await repository.confirmDispatch(authority);
      expect(current).toBe(true);
      expect(
        start({
          signal: controls.signal,
          expiresAtMs: executionDeadlineMs,
          isCurrent: () => current && controls.utcNow() < permit.expiresAtMs,
        }),
      ).toBe(true);
    },
  });
  expect(run.receipt).toMatchObject({
    delivery: 'responded',
    completion: 'evidenced',
    metering: { exact: knownUsage },
  });
  confirmed(
    await repository.settleAttempt({
      ...isolated,
      lease,
      operationId: 'isolation-settle',
      receipt: run.receipt,
      observations: run.observations,
    }),
  );
  const acceptedPeer = await repository.readCase(original.identity);
  expect(acceptedPeer).toMatchObject({
    identity: original.identity,
    accepted: {
      attemptId,
      position: 0,
      decision: { basis: basis.identity, outcome: 'maybe' },
    },
    participations: [
      { attemptId: lost.identity.attemptId, ordinal: 1, position: 0 },
      { attemptId, ordinal: 2, position: 0, disposition: 'accepted' },
    ],
  });
  confirmed(await repository.close({ lease, operationId: 'isolation-close' }));
  env.advance(1_000);

  const continued = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        logicalCommandId: 'recomposed-command',
        commandLimit: oneRequest,
      },
      controls,
    ),
  );
  expect(
    server.requests.map(({ body }) =>
      catalogOrder(body).map(({ title }) => title),
    ),
  ).toEqual([
    [a.vacancy.observation.content.title, b.vacancy.observation.content.title],
    [a.vacancy.observation.content.title],
    [b.vacancy.observation.content.title, c.vacancy.observation.content.title],
  ]);
  expect(server.starts).toHaveLength(3);
  expect(server.errors).toEqual([]);
  expect(continued.cases[0]?.work).toEqual(acceptedPeer);
  const generated = continued.attempts.find(
    ({ logicalCommandId }) => logicalCommandId === 'recomposed-command',
  );
  expect(generated).toMatchObject({
    identity: {
      group: {
        members: [
          { identity: originalPeer.identity, position: 0, localId: 'p1' },
          { identity: { caseId: c.caseId }, position: 1, localId: 'p2' },
        ],
      },
    },
    metering: { exact: knownUsage, effectiveDebit: knownUsage },
  });
  const generatedId = generated?.identity.attemptId;
  expect(continued.cases[1]?.work).toMatchObject({
    identity: originalPeer.identity,
    accepted: {
      attemptId: generatedId,
      position: 0,
      decision: { basis: originalPeer.identity.basis },
    },
    participations: [
      { attemptId: lost.identity.attemptId, ordinal: 1, position: 1 },
      {
        attemptId: generatedId,
        ordinal: 2,
        position: 0,
        disposition: 'accepted',
      },
    ],
  });
  expect(continued.cases[2]?.work).toMatchObject({
    accepted: { attemptId: generatedId, position: 1 },
    participations: [{ attemptId: generatedId, ordinal: 1, position: 1 }],
  });

  const allowanceBeforeReadback = await repository.readAllowance(scopeId);
  for (const logicalCommandId of ['readback-one', 'readback-two']) {
    const reopened = trace(
      await runDurableScreeningEvaluation(
        { ...command, logicalCommandId },
        controls,
      ),
    );
    expect(reopened.cases).toEqual(continued.cases);
    expect(reopened.attempts).toHaveLength(3);
    expect(reopened.attempts).toEqual(
      expect.arrayContaining([...continued.attempts]),
    );
    const exactInputs = reopened.attempts.map(
      ({ metering }) => metering?.exact.inputTokens ?? 0,
    );
    const debits = reopened.attempts.map(
      ({ metering }) => metering?.effectiveDebit,
    );
    expect(exactInputs.reduce((sum, units) => sum + units, 0)).toBe(500);
    expect(debits).toEqual(
      expect.arrayContaining([reservation, knownUsage, knownUsage]),
    );
    expect(await repository.readAllowance(scopeId)).toEqual(
      allowanceBeforeReadback,
    );
    expect(server.requests).toHaveLength(3);
  }
  expect(allowanceBeforeReadback?.meters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'parent-requests', remaining: 9 }),
      expect.objectContaining({ id: 'model-input', remaining: 54_500 }),
      expect.objectContaining({ id: 'model-generation', remaining: 3_200 }),
      expect.objectContaining({ id: 'parent-combined', remaining: 57_700 }),
    ]),
  );
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(3);
}, 90_000);

function failNativeTerminalDelivery() {
  const sample = createScreeningAgent({ model: profile.model });
  type Agent = typeof sample;
  const prototype = z
    .custom<Pick<Agent, 'runAsync'>>(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        'runAsync' in value &&
        typeof value.runAsync === 'function',
    )
    .parse(Reflect.getPrototypeOf(sample));
  const run = z
    .custom<Agent['runAsync']>((value) => typeof value === 'function')
    .parse(Reflect.get(prototype, 'runAsync'));
  return vi
    .spyOn(prototype, 'runAsync')
    .mockImplementationOnce(async function* (this: Agent, context) {
      for await (const event of run.call(this, context)) {
        if (
          event.content?.role === 'model' &&
          event.content.parts?.some(({ text }) => text)
        ) {
          throw new Error('Synthetic native terminal delivery failed');
        }
        yield event;
      }
    });
}

it('preserves the physical receipt when ADK cannot publish', async () => {
  const payloads = [
    {
      status: 200,
      body: response(JSON.stringify({ results: [member('p1')] })),
    },
    {
      status: 400,
      body: JSON.stringify({
        error: {
          code: 'json_validate_failed',
          failed_generation: 'SYNTHETIC_FAILED_GENERATION',
        },
      }),
    },
    {
      status: 400,
      body: JSON.stringify({ error: { code: 'json_validate_failed' } }),
    },
    { status: 200, body: response('SYNTHETIC_MALFORMED_MODEL_OUTPUT') },
    { status: 200, body: response('') },
    {
      status: 200,
      body: response(null, metering, 'SYNTHETIC_REFUSAL_DETAILS'),
    },
  ];
  const server = await workerGroqListener(
    ({ response: reply }) => {
      const entry = payloads.shift();
      if (!entry) {
        throw new Error('Unexpected follow-up request');
      }
      reply.writeHead(entry.status, { 'content-type': 'application/json' });
      reply.end(entry.body);
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server);
  const [first] = firstTwo(env.inputs);
  const terminal = failNativeTerminalDelivery();
  const outcomes = [
    {
      receipt: { completion: 'evidenced', envelope: 'attributable' },
      known: true,
    },
    {
      receipt: {
        disposition: 'generation_failed',
        completion: 'evidenced',
        status: 400,
        code: 'json_validate_failed',
      },
      known: false,
    },
    {
      receipt: {
        disposition: 'unproven_completion',
        completion: 'unproven',
        status: 400,
      },
      known: false,
    },
    {
      receipt: { disposition: 'completed', completion: 'evidenced' },
      known: true,
    },
    {
      receipt: { disposition: 'completed', completion: 'evidenced' },
      known: true,
    },
    {
      receipt: { disposition: 'refused', completion: 'unproven' },
      known: true,
    },
  ] as const;
  for (const [index, { receipt, known }] of outcomes.entries()) {
    const { command, controls } = env.campaign(
      'completion-' + String(index),
      1,
      [first.caseId],
    );
    const before = server.requests.length;
    const run = trace(await runDurableScreeningEvaluation(command, controls));
    expect(server.requests).toHaveLength(before + 1);
    expect(run.attempts).toMatchObject([
      {
        receipt: { ...receipt, observedStart: true },
        metering: {
          reservation,
          effectiveDebit: known ? knownUsage : reservation,
        },
      },
    ]);
    const [attempt] = run.attempts;
    expect(attempt?.receipt?.metering.exact.inputTokens).toBe(
      known ? 250 : undefined,
    );
    expect(attempt?.receipt?.metering.exact.completionTokens).toBe(
      known ? 50 : undefined,
    );
    expect(attempt?.receipt?.metering.exact.combinedTokens).toBe(
      known ? 300 : undefined,
    );
    if (!known) {
      expect(attempt?.metering).toMatchObject({
        uncertainLiability: {
          inputTokens: 5_000,
          completionTokens: 300,
          combinedTokens: 5_300,
        },
      });
    }
    expect(run.cases).toMatchObject([{ work: { accepted: null } }]);
    const participations = run.cases[0]?.work?.participations;
    expect(participations).toHaveLength(1);
    expect(participations?.[0]?.disposition).not.toBe('accepted');
    if (index === 0) {
      expect(terminal).toHaveBeenCalled();
      expect(run.attempts).toMatchObject([
        {
          receipt: {
            metering: { exact: knownUsage },
            envelope: 'attributable',
          },
        },
      ]);
      expect(run.cases).toMatchObject([
        {
          work: {
            participations: [
              {
                observation: {
                  present: true,
                  structuralValid: true,
                  rawOutcome: 'maybe',
                },
              },
            ],
          },
        },
      ]);
    }
    env.advance(1_000);
  }
  expect(payloads).toEqual([]);
  expect(server.errors).toEqual([]);
  for (const collection of [
    'screeningAttempts',
    'screeningWork',
    'screeningOperations',
  ]) {
    const records = (await env.db.collection(collection).get()).docs.map(
      (doc) => doc.data(),
    );
    expect(JSON.stringify(records)).not.toMatch(
      /SYNTHETIC_(FAILED_GENERATION|MALFORMED_MODEL_OUTPUT|REFUSAL_DETAILS)/,
    );
    expect(JSON.stringify(records)).not.toContain(syntheticCredential);
  }
}, 60_000);

it('keeps historical readback and rejects mismatched v3 authority', async () => {
  const server = await workerGroqListener(
    ({ response: reply, body }) => {
      reply.end(
        response(
          JSON.stringify({
            results: members(body).map(({ id }) => member(id)),
          }),
        ),
      );
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server, 'held-out', 1);
  const [first, second] = firstTwo(env.inputs);
  const { command, permit, controls } = env.campaign('pinned-held-out', 2);
  const override = env.campaign('pinned-held-out', 2, [first.caseId]);
  const wrongInput = { ...env.inputs, cases: env.inputs.cases.toReversed() };
  for (const [subject, effects] of [
    [{ ...command, manifest: { ...command.manifest, groupSize: 1 } }, controls],
    [
      command,
      {
        ...controls,
        verifyCapability: () =>
          Promise.resolve({
            ...permit,
            campaignDigest: digest('wrong campaign'),
          }),
      },
    ],
    [
      command,
      {
        ...controls,
        verifyCapability: () =>
          Promise.resolve({ ...permit, expiresAtMs: permit.validFromMs }),
      },
    ],
    [
      command,
      {
        ...controls,
        readInputs: () =>
          Promise.resolve({ profile: env.candidate, inputs: wrongInput }),
      },
    ],
    [override.command, override.controls],
    [command, env.effects],
  ] as const) {
    expect(await runDurableScreeningEvaluation(subject, effects)).toMatchObject(
      { kind: 'refused' },
    );
    expect(env.loadCredential).not.toHaveBeenCalled();
    expect(server.requests).toEqual([]);
    expect(server.starts).toEqual([]);
  }
  const executed = trace(
    await runDurableScreeningEvaluation(command, controls),
  );
  expect(executed.cases.map(({ caseId }) => caseId)).toEqual(
    env.inputs.cases.map(({ caseId }) => caseId),
  );
  expect(executed.cases).toHaveLength(60);
  expect(executed.attempts).toHaveLength(1);
  expect(
    executed.attempts[0]?.identity.group.members.map(
      ({ identity }) => identity.caseId,
    ),
  ).toEqual([first.caseId, second.caseId]);
  const replay = trace(
    await runDurableScreeningEvaluation(
      {
        ...command,
        logicalCommandId: 'held-out-readback',
      },
      controls,
    ),
  );
  expect(replay.cases).toEqual(executed.cases);
  expect(replay.attempts).toEqual(executed.attempts);
  expect(server.requests).toHaveLength(1);
}, 90_000);

it('emits safe versioned CLI diagnostics without opening evaluation references', async () => {
  const server = await workerGroqListener(
    ({ response: reply }) => {
      reply.end(response(JSON.stringify({ results: [member('p1')] })));
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server);
  const [first] = firstTwo(env.inputs);
  const { command, permit } = env.campaign('versioned-cli', 1, [first.caseId]);
  const privateDir = await mkdtemp(join(tmpdir(), 'jobscout-v3-cli-'));
  onTestFinished(() => rm(privateDir, { recursive: true, force: true }));
  const manifest = join(privateDir, 'controlled-manifest.json');
  const preload = join(privateDir, 'observe-references.mjs');
  const { hubUrl, ...store } = env.target.store;
  await writeFile(
    manifest,
    JSON.stringify({
      command,
      capability: permit,
      store: { ...store, hubPort: Number(new URL(hubUrl).port) },
      transport: { port: server.transport.port, ca: server.transport.ca },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    preload,
    [
      "import fs from 'node:fs/promises';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'Date.now = () => ' + String(Date.parse(env.inputs.asOf)) + ';',
      'const open = fs.open;',
      'fs.open = function (file, ...args) {',
      '  if (/\\.(labels|scripts|adjudication)\\.json$/i.test(String(file))) {',
      '    process.stderr.write("SYNTHETIC_REFERENCE_READ\\n");',
      '    throw new Error("Unexpected reference access during execution");',
      '  }',
      '  return open.call(this, file, ...args);',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n'),
  );
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      '--conditions=@job-scout/source',
      '--import',
      pathToFileURL(preload).href,
      fileURLToPath(new URL('./durable-evaluation-cli.ts', import.meta.url)),
      '--target',
      'evaluation',
      '--manifest',
      manifest,
    ],
    {
      cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
      timeout: 25_000,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        JOBSCOUT_ENV: 'test',
        JOBSCOUT_PROVIDER_MODE: 'offline',
        METADATA_SERVER_DETECTION: 'none',
        GOOGLE_CLOUD_PROJECT: 'demo-job-scout-eval',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8082',
      },
    },
  );
  expect(stderr).toBe('');
  expect(JSON.parse(stdout)).toMatchObject({
    status: 'completed',
    schemaVersion: 3,
    campaignId: command.manifest.campaignId,
    observedStarts: 1,
    accepted: 1,
  });
  expect(stdout).not.toContain(first.caseId);
  expect(stdout).not.toContain(manifest);
  expect(stdout).not.toContain(syntheticCredential);
  expect(server.requests).toHaveLength(1);
}, 60_000);

it('charges contradictory receipts through historical B1', async () => {
  const server = await workerGroqListener(
    ({ response: reply, body }) => {
      reply.end(
        response(historicalDecision(body), {
          prompt_tokens: 5_200,
          completion_tokens: 300,
          total_tokens: 200,
        }),
      );
      return Promise.resolve();
    },
    () => undefined,
  );
  const env = await setup(server, 'held-out');
  const [first] = firstTwo(env.inputs);
  const command = {
    ...env.historical,
    commandLimit: { ...env.historical.commandLimit, requests: 1 },
  };
  const run = await runDurableScreeningEvaluation(command, env.effects);
  expect(run.kind).toBe('completed');
  if (run.kind !== 'completed') {
    throw new Error(
      'Unversioned B1 command must still produce its historical trace',
    );
  }
  expect(server.errors).toEqual([]);
  expect(server.requests).toHaveLength(1);
  expect(server.starts).toHaveLength(1);
  const row = await env.repository.readCase({
    campaignId: env.historical.manifest.campaignId,
    caseId: first.caseId,
  });
  expect(row).toMatchObject({
    identity: {
      campaignDigest: hashIngestionJson([
        'b1-controlled-evaluation-v1',
        env.historical.manifest,
        screeningInstructionVersionV2,
      ]),
      requestDigest: server.starts[0]?.bodySha256,
    },
    accepted: { outcome: 'maybe' },
    attempts: [
      {
        ordinal: 1,
        charge: {
          requests: 1,
          inputTokens: 5_000,
          completionTokens: 300,
          combinedTokens: 5_300,
        },
        settlement: {
          kind: 'accepted',
          usage: null,
          conservativeCharge: { combinedTokens: 5_500 },
        },
      },
    ],
  });
  const [storedCommand] = (await env.db.collection('screeningCommands').get())
    .docs;
  expect(storedCommand?.get('debit')).toEqual({
    requests: 1,
    inputTokens: 5_200,
    completionTokens: 300,
    combinedTokens: 5_500,
  });
  const [quota] = (await env.db.collection('screeningQuota').get()).docs;
  expect(quota?.get('closed')).toBe(true);
  expect(quota?.get('allowance.meters')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'parent-requests', remaining: 11 }),
      expect.objectContaining({ id: 'model-input', remaining: 54_800 }),
      expect.objectContaining({ id: 'model-generation', remaining: 3_300 }),
      expect.objectContaining({ id: 'parent-combined', remaining: 58_100 }),
    ]),
  );
  expect(run.trace).toMatchObject({
    metrics: {
      known: { combinedTokens: 0 },
      conservative: { combinedTokens: 5_500 },
    },
  });
  const resumed = await runDurableScreeningEvaluation(
    {
      ...env.historical,
      logicalCommandId: 'historical-b1-readback',
    },
    env.effects,
  );
  expect(resumed).toMatchObject({
    kind: 'completed',
    trace: {
      metrics: {
        observedStarts: 1,
        accepted: 1,
        known: { combinedTokens: 0 },
        conservative: { combinedTokens: 5_500 },
      },
    },
  });
  expect(server.requests).toHaveLength(1);
  expect(server.starts).toHaveLength(1);
  expect((await quota?.ref.get())?.get('allowance.meters')).toEqual(
    quota?.get('allowance.meters'),
  );
  expect((await storedCommand?.ref.get())?.get('debit')).toEqual(
    storedCommand?.get('debit'),
  );
  expect(
    (await env.db.collection('screeningCommands').get()).docs
      .filter((doc) => doc.id !== storedCommand?.id)
      .map((doc): unknown => doc.get('debit')),
  ).toEqual([
    { requests: 0, inputTokens: 0, completionTokens: 0, combinedTokens: 0 },
  ]);
}, 90_000);
