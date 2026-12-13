import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  BaseLlm,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
  zodObjectToSchema,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  candidateProfileSchema,
  prepareRankingInputV1,
  screeningVacancyInputSchema,
} from '@job-scout/core';
import {
  decodeRankingResponseV1,
  prepareGroqRankingAttemptV1,
  runGroqRankingAttemptV1,
  type GroqRankingControlsV1,
} from './index.ts';
import { listenForGroq } from './test-fixtures/b1/https.ts';

const example = z
  .object({
    profile: candidateProfileSchema,
    vacancy: screeningVacancyInputSchema,
    oracle: z.object({
      instruction: z.string(),
      profile: z.string(),
      user: z.looseObject({}),
      capture: z.looseObject({}),
      post: z.looseObject({}),
    }),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          '../../core/src/test-fixtures/ranking/example.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );
const route = {
  model: 'openai/gpt-oss-120b',
  maxInputTokens: 7_000,
  maxCompletionTokens: 1_200,
};
const approved = {
  id: 'p1',
  score: 0,
  reason: 'The vacancy is outside the stated direction.',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function sha(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function wireOracle() {
  const user = JSON.stringify(example.oracle.user);
  const replace = (_key: string, value: unknown): unknown => {
    if (value === '<instruction>') {
      return example.oracle.instruction;
    }
    if (value === '<user-message>') {
      return user;
    }
    return value;
  };
  return {
    user,
    capture: JSON.stringify(
      JSON.parse(JSON.stringify(example.oracle.capture), replace),
    ),
    post: JSON.stringify(
      JSON.parse(JSON.stringify(example.oracle.post), replace),
    ),
  };
}

function ready(revision = 1) {
  const input = prepareRankingInputV1(example.profile, {
    ...example.vacancy,
    revision,
    campaignId: 'ranking-agent-contract',
    datasetId: 'f53eb14d-6853-4725-9bb0-32115aa4fb5b',
    caseId: 'synthetic-backend',
  });
  if (input.kind !== 'ok') {
    throw new Error('Expected the normative ranking input to be admitted');
  }
  const result = prepareGroqRankingAttemptV1(input.value, route);
  if (result.kind !== 'ok') {
    throw new Error('Expected the normative ranking request to be admitted');
  }
  return { input: input.value, prepared: result.value };
}

function controls(offlineTransport: GroqRankingControlsV1['offlineTransport']) {
  if (!offlineTransport) {
    throw new Error('Tests require an isolated loopback TLS transport');
  }
  const signal = new AbortController().signal;
  const observeCapture = vi.fn<(capture: unknown) => void>();
  const starts: boolean[] = [];
  const effects: GroqRankingControlsV1 = {
    now: () => 1,
    signal,
    executionDeadlineMs: 2_000,
    cleanupDeadlineMs: 3_000,
    credential: 'synthetic-ranking-test',
    offlineTransport,
    observeCapture,
    authorizeAndStart(start) {
      const permit = { signal, expiresAtMs: 2_000, isCurrent: () => true };
      starts.push(start(permit), start(permit));
      return Promise.resolve();
    },
  };
  return { effects, observeCapture, starts };
}

function reply(content: string | null, refusal: string | null = null) {
  return JSON.stringify({
    id: 'synthetic-ranking-response',
    object: 'chat.completion',
    model: route.model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal },
      },
    ],
    usage: {
      prompt_tokens: 442,
      completion_tokens: 78,
      total_tokens: 520,
      completion_tokens_details: { reasoning_tokens: 51 },
    },
  });
}

it('assembles the pinned profile, instruction, capture and POST oracle without application serialization', () => {
  const oracle = wireOracle();
  for (const [content, bytes, digest] of [
    [
      example.oracle.instruction,
      2041,
      '30d9b64a9af199ee4faf6f7a07409fe947d14e8de5e1807439f3c15d01faec80',
    ],
    [
      oracle.user,
      3405,
      'be0093982c100691bf17d40aa4a83bb9649516b391bb38227c3f84f101d314f2',
    ],
    [
      oracle.capture,
      6098,
      '5255a8f83c91cbfe3c8289d88f37d2d907d3b7f831a79e25fcbc29286922d4dc',
    ],
    [
      oracle.post,
      6239,
      'd6e5a83b54e89f8fb4ebda611f5a474f2ac100599415ebde12358e516121728f',
    ],
  ] as const) {
    expect(Buffer.byteLength(content)).toBe(bytes);
    expect(sha(content)).toBe(digest);
  }
  expect(example.oracle.instruction).not.toMatch(/\r|\ufeff/u);
  expect(example.oracle.instruction.endsWith('\n')).toBe(false);
});

it('observes the normative stock ADK seam with an in-memory model', async () => {
  const expected = wireOracle();
  const hits: unknown[] = [];
  class Probe extends BaseLlm {
    override async *generateContentAsync(
      { model, config, contents, toolsDict, liveConnectConfig }: LlmRequest,
      stream?: boolean,
    ): AsyncGenerator<LlmResponse> {
      expect(Object.keys(toolsDict)).toEqual([]);
      expect(
        Object.values(liveConnectConfig).filter((value) => value !== undefined),
      ).toEqual([]);
      hits.push({ model, config, contents, stream });
      yield await Promise.resolve({
        content: { role: 'model', parts: [{ text: JSON.stringify(approved) }] },
        turnComplete: true,
      });
    }

    override connect(): never {
      throw new Error(
        'A ranking probe must never connect to a streaming model',
      );
    }
  }
  const agentName = 'vacancy_ranker_v1';
  const agent = new LlmAgent({
    name: agentName,
    model: new Probe({ model: route.model }),
    instruction: example.oracle.instruction,
    outputSchema: zodObjectToSchema(
      z.object({
        id: z.enum(['p1']),
        score: z.number().int().min(0).max(100),
        reason: z.string(),
      }),
    ),
    includeContents: 'none',
    disallowTransferToParent: true,
    disallowTransferToPeers: true,
  });
  const runner = new InMemoryRunner({ agent, appName: agentName });
  const userId = 'synthetic-ranking-user';
  const session = await runner.sessionService.createSession({
    appName: agentName,
    userId,
  });
  const runConfig = { streamingMode: StreamingMode.NONE, maxLlmCalls: 1 };
  Object.defineProperty(runConfig, 'enableAffectiveDialog', {
    value: undefined,
    enumerable: true,
  });
  const terminal: unknown[] = [];
  for await (const event of runner.runAsync({
    userId,
    sessionId: session.id,
    newMessage: { role: 'user', parts: [{ text: expected.user }] },
    runConfig,
  })) {
    if (event.turnComplete) {
      terminal.push(event.author);
    }
  }
  const capture: unknown = JSON.parse(expected.capture);
  expect(hits).toEqual([capture]);
  expect(terminal).toEqual([agentName]);
});

it('binds the actual stock ADK capture to the exact singleton wire request', async () => {
  const oracle = wireOracle();
  const server = await listenForGroq(({ response }) =>
    response.end(reply(JSON.stringify(approved))),
  );
  const { prepared } = ready();
  const { effects, observeCapture, starts } = controls(server.transport);
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(Object.isFrozen(prepared.request)).toBe(true);
  expect(prepared).toMatchObject({
    captureBytes: 6098,
    captureSha256: sha(oracle.capture),
    request: { bodyBytes: 6239, bodySha256: sha(oracle.post) },
    charge: {
      requests: 1,
      inputTokens: 7_000,
      completionTokens: 1_200,
      combinedTokens: 8_200,
    },
  });
  const result = await runGroqRankingAttemptV1(prepared, effects);
  expect(observeCapture).toHaveBeenCalledExactlyOnceWith(
    JSON.parse(oracle.capture),
  );
  expect(result).toMatchObject({
    receipt: {
      delivery: 'responded',
      observedStart: true,
      completion: 'evidenced',
      disposition: 'completed',
    },
    observation: {
      expectedId: 'p1',
      attributable: true,
      rawScore: 0,
      result: approved,
      disposition: 'valid',
    },
  });
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]?.body).toEqual(Buffer.from(oracle.post));
  expect(starts).toEqual([true, false]);

  const replay = await runGroqRankingAttemptV1(prepared, effects);
  expect(replay.receipt).toMatchObject({
    observedStart: false,
    delivery: 'unsent',
  });
  const foreign = { ...ready(2).prepared, request: prepared.request };
  const mismatched = await runGroqRankingAttemptV1(foreign, effects);
  expect(mismatched.receipt).toMatchObject({
    observedStart: false,
    delivery: 'unsent',
  });
  expect(server.requests).toHaveLength(1);
});

it('does not prepare a foreign input, route or over-limit wire payload', () => {
  const { input } = ready();
  expect(prepareGroqRankingAttemptV1({ ...input }, route)).toMatchObject({
    kind: 'unresolved',
  });
  expect(
    prepareGroqRankingAttemptV1(input, {
      ...route,
      model: 'openai/gpt-oss-20b',
    }),
  ).toMatchObject({ kind: 'unresolved' });
  expect(
    prepareGroqRankingAttemptV1(input, { ...route, maxCompletionTokens: 1199 }),
  ).toMatchObject({ kind: 'unresolved' });
  const description =
    'Encode JSON "quoted" and retain Łódź in every example. '.repeat(21);
  const doubleEscaping = Array.from({ length: 41 }, () =>
    description.trim(),
  ).join('\n\n');
  const oversized = prepareRankingInputV1(example.profile, {
    ...example.vacancy,
    datasetId: 'f53eb14d-6853-4725-9bb0-32115aa4fb5b',
    campaignId: 'ranking-agent-contract',
    caseId: 'larger-than-wire',
    observation: {
      ...example.vacancy.observation,
      content: {
        ...example.vacancy.observation.content,
        description: {
          coverage: 'full_as_supplied',
          format: 'text',
          original: doubleEscaping,
          text: doubleEscaping,
        },
      },
    },
  });
  if (oversized.kind === 'ok') {
    expect(prepareGroqRankingAttemptV1(oversized.value, route)).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'request_too_large' },
    });
  } else {
    expect(oversized.problem.code).toBe('projection_too_large');
  }
});

it('separates strict ranking validation from raw score attribution and physical outcomes', async () => {
  const reasonAtLimit = 'é'.repeat(255) + '  ';
  for (const [score, reason] of [
    [0, approved.reason],
    [100, reasonAtLimit],
  ] as const) {
    const raw = { ...approved, score, reason };
    expect(decodeRankingResponseV1(Buffer.from(JSON.stringify(raw)))).toEqual({
      expectedId: 'p1',
      attributable: true,
      rawScore: score,
      result: { ...raw, reason: reason.trim() },
      disposition: 'valid',
    });
  }
  for (const [label, raw, attributable, rawScore] of [
    ['malformed JSON', '{"id":"p1"', false, null],
    ['multiple values', JSON.stringify(approved) + '{}', false, null],
    [
      'escaped duplicate key',
      '{"id":"p1","score":0,"\\u0073core":90,"reason":"Relevant."}',
      false,
      null,
    ],
    ['foreign ID', JSON.stringify({ ...approved, id: 'p2' }), false, null],
    ['coerced score', JSON.stringify({ ...approved, score: '0' }), true, null],
    [
      'out-of-range score',
      JSON.stringify({ ...approved, score: 101 }),
      true,
      null,
    ],
    [
      'fractional score',
      JSON.stringify({ ...approved, score: 0.1 }),
      true,
      null,
    ],
    [
      'over-limit reason before trim',
      JSON.stringify({ ...approved, reason: reasonAtLimit + ' ' }),
      true,
      0,
    ],
    ['blank reason', JSON.stringify({ ...approved, reason: '   ' }), true, 0],
    [
      'line ending',
      JSON.stringify({ ...approved, reason: 'One\nTwo' }),
      true,
      0,
    ],
    [
      'bidi',
      JSON.stringify({ ...approved, reason: 'Unknown\u202e condition.' }),
      true,
      0,
    ],
    [
      'control text',
      JSON.stringify({ ...approved, reason: 'Unknown\u0000 condition.' }),
      true,
      0,
    ],
    [
      'private disclosure',
      JSON.stringify({
        ...approved,
        reason: 'Apply to exposed@example.invalid.',
      }),
      true,
      0,
    ],
    ['missing reason', '{"id":"p1","score":0}', true, 0],
    ['extra field', JSON.stringify({ ...approved, action: 'open' }), true, 0],
  ] as const) {
    expect(decodeRankingResponseV1(Buffer.from(raw)), label).toMatchObject({
      expectedId: 'p1',
      attributable,
      rawScore,
      result: null,
      disposition: 'invalid_response',
    });
  }
  const invalidUtf8 = Buffer.concat([
    Buffer.from('{"id":"p1","score":0,"reason":"'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"}'),
  ]);
  expect(decodeRankingResponseV1(invalidUtf8)).toMatchObject({
    attributable: false,
    rawScore: null,
    result: null,
  });

  const server = await listenForGroq(({ response }) =>
    response.end(reply(null, 'Synthetic refusal')),
  );
  const result = await runGroqRankingAttemptV1(
    ready().prepared,
    controls(server.transport).effects,
  );
  expect(result.receipt).toMatchObject({
    delivery: 'responded',
    observedStart: true,
    disposition: 'refused',
  });
  expect(result.observation?.result ?? null).toBeNull();
});

it.each([
  ['completed', 200, reply(''), 'evidenced'],
  ['unproven_completion', 200, '{}', 'unproven'],
  [
    'generation_failed',
    400,
    JSON.stringify({
      error: { code: 'json_validate_failed', failed_generation: '{"id":"p1"' },
    }),
    'evidenced',
  ],
] as const)(
  'records %s separately from accepted scores',
  async (disposition, status, body, completion) => {
    const server = await listenForGroq(({ response }) => {
      response.writeHead(status);
      response.end(body);
    });
    const { effects } = controls(server.transport);
    const result = await runGroqRankingAttemptV1(ready().prepared, effects);
    expect(result.receipt).toMatchObject({
      delivery: 'responded',
      observedStart: true,
      disposition,
      completion,
    });
    expect(result.observation?.result ?? null).toBeNull();
  },
);

it('rejects a changed actual ADK user part before reserving a send', async () => {
  const spy = vi.spyOn(InMemoryRunner.prototype, 'runAsync');
  const runAsync = spy.getMockImplementation();
  if (!runAsync) {
    throw new Error('Expected the stock ADK runner');
  }
  spy.mockImplementation(function (this: InMemoryRunner, request) {
    return runAsync.call(this, {
      ...request,
      newMessage: {
        role: 'user',
        parts: [{ text: wireOracle().user + ' ' }],
      },
    });
  });
  const server = await listenForGroq(({ response }) =>
    response.end(reply(JSON.stringify(approved))),
  );
  const { effects, starts } = controls(server.transport);
  const result = await runGroqRankingAttemptV1(ready().prepared, effects);
  expect(result.receipt).toMatchObject({
    delivery: 'unsent',
    observedStart: false,
  });
  expect(starts).toEqual([]);
  expect(server.requests).toEqual([]);
});

it('withholds a valid completion when the stock runner cannot close cleanly', async () => {
  const spy = vi.spyOn(InMemoryRunner.prototype, 'runAsync');
  const runAsync = spy.getMockImplementation();
  if (!runAsync) {
    throw new Error('Expected the stock ADK runner');
  }
  spy.mockImplementation(async function* (this: InMemoryRunner, request) {
    yield* runAsync.call(this, request);
    throw new Error('Synthetic ADK cleanup interruption');
  });
  const server = await listenForGroq(({ response }) =>
    response.end(reply(JSON.stringify(approved))),
  );
  const result = await runGroqRankingAttemptV1(
    ready().prepared,
    controls(server.transport).effects,
  );
  expect(result.receipt).toMatchObject({
    disposition: 'cleanup_failed',
    completion: 'evidenced',
    observedStart: true,
  });
  expect(result.observation?.result ?? null).toBeNull();
  expect(server.requests).toHaveLength(1);
});

it('retains a timed-out physical start without supplying a score', async () => {
  const prepared = ready().prepared;
  const received = Promise.withResolvers<undefined>();
  const server = await listenForGroq(() => {
    received.resolve(undefined);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 1;
  const { effects } = controls(server.transport);
  const execution = runGroqRankingAttemptV1(prepared, {
    ...effects,
    now: () => now,
  });
  const started = await Promise.race([
    received.promise.then(() => true),
    execution.then(() => false),
  ]);
  expect(started).toBe(true);
  now = effects.executionDeadlineMs;
  await vi.advanceTimersByTimeAsync(now);
  const result = await execution;
  expect(result.receipt).toMatchObject({
    delivery: 'possible',
    observedStart: true,
    completion: 'unproven',
    disposition: 'timeout',
  });
  expect(result.observation?.rawScore ?? null).toBeNull();
  expect(server.requests).toHaveLength(1);
});
