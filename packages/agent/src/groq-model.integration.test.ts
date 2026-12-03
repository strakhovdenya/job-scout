import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { rootCertificates } from 'node:tls';
import * as adk from '@google/adk';
import { canonicalIngestionJson } from '@job-scout/core';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { GroqScreeningControls } from './groq-model.ts';
import {
  prepareGroqScreeningAttempt,
  runGroqScreeningAttempt,
  type GroqOfflineTransport,
} from './index.ts';
import {
  accepted,
  groundedWire,
  groqBasis,
  groqProfile,
} from './test-fixtures/b1/basis.ts';
import { listenForGroq } from './test-fixtures/b1/https.ts';

const usage = {
  requests: 1,
  inputTokens: 101,
  completionTokens: 32,
  combinedTokens: 133,
};

function completion(content: string) {
  return JSON.stringify({
    id: 'synthetic-response',
    object: 'chat.completion',
    created: 1,
    model: groqProfile.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.combinedTokens,
      completion_tokens_details: { reasoning_tokens: 8 },
    },
  });
}

function attempt(offlineTransport: GroqOfflineTransport) {
  const basis = groqBasis();
  const prepared = accepted(prepareGroqScreeningAttempt(basis, groqProfile));
  const signal = new AbortController().signal;
  const now = () => performance.now();
  const executionDeadlineMs = now() + 2_000;
  const cleanupDeadlineMs = executionDeadlineMs + 250;
  const authorize = vi.fn(
    (start: Parameters<GroqScreeningControls['authorizeAndStart']>[0]) => {
      start({
        signal,
        expiresAtMs: executionDeadlineMs,
        isCurrent: () => true,
      });
      return Promise.resolve();
    },
  );
  const controls: GroqScreeningControls = {
    basis,
    signal,
    now,
    executionDeadlineMs,
    cleanupDeadlineMs,
    credential: 'synthetic-b1-test-only',
    offlineTransport,
    authorizeAndStart: authorize,
  };

  return { prepared, controls, authorize };
}

function observeAdk(mutate?: (request: adk.LlmRequest) => void) {
  const descriptor = Object.getOwnPropertyDescriptor(
    adk.LlmAgent.prototype,
    'canonicalModel',
  );
  if (!descriptor?.get) {
    throw new Error('Pinned ADK canonicalModel accessor is unavailable');
  }

  const captures: unknown[] = [];
  const observed = new WeakSet<adk.BaseLlm>();
  vi.spyOn(adk.LlmAgent.prototype, 'canonicalModel', 'get').mockImplementation(
    function (this: adk.LlmAgent) {
      const model: unknown = descriptor.get?.call(this);
      if (!adk.isBaseLlm(model)) {
        throw new Error('Expected the actual ADK model');
      }
      if (!observed.has(model)) {
        observed.add(model);
        const generate = model.generateContentAsync.bind(model);
        vi.spyOn(model, 'generateContentAsync').mockImplementation(
          (request, stream, signal) => {
            mutate?.(request);
            captures.push(
              structuredClone({
                model: request.model,
                stream,
                contents: request.contents,
                config: request.config,
              }),
            );
            return generate(request, stream, signal);
          },
        );
      }
      return model;
    },
  );
  return captures;
}

function preventExternalDns() {
  const unexpected = () => {
    throw new Error('Unexpected non-fixture DNS resolution');
  };
  vi.spyOn(dns, 'lookup').mockImplementation(unexpected);
  vi.spyOn(dns.promises, 'lookup').mockImplementation(unexpected);
}

afterEach(() => {
  vi.restoreAllMocks();
});

const groqBody = z.looseObject({
  model: z.string(),
  stream: z.boolean(),
  n: z.number().optional(),
  temperature: z.number(),
  top_p: z.number(),
  reasoning_effort: z.string(),
  include_reasoning: z.boolean(),
  max_completion_tokens: z.number(),
  messages: z.array(z.strictObject({ role: z.string(), content: z.string() })),
  response_format: z.strictObject({
    type: z.literal('json_schema'),
    json_schema: z.strictObject({
      name: z.string(),
      strict: z.literal(true),
      schema: z.looseObject({
        type: z.literal('object'),
        additionalProperties: z.literal(false),
        properties: z.record(z.string(), z.unknown()),
        required: z.array(z.string()),
      }),
    }),
  }),
});

it('observes one authorized pinned HTTPS request and no follow-up', async () => {
  const server = await listenForGroq(({ response }) => {
    response.setHeader('content-type', 'application/json');
    response.end(completion(JSON.stringify(groundedWire)));
  });
  preventExternalDns();
  const captures = observeAdk();
  const nativeRun = vi.spyOn(adk.Runner.prototype, 'runAsync');
  const nativeClose = vi.spyOn(adk.Runner.prototype, 'close');
  const { prepared, controls, authorize } = attempt(server.transport);

  const result = await runGroqScreeningAttempt(prepared, controls);
  expect(result).toMatchObject({
    kind: 'accepted',
    usage,
    delivery: 'responded',
    rawOutcome: 'maybe',
    cleanup: 'closed',
    decision: { contractVersion: 2, basis: controls.basis.identity },
  });
  expect(nativeRun).toHaveBeenCalledTimes(1);
  expect(nativeClose).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(captures).toStrictEqual([prepared.expectedCapture]);
  expect(server.requests).toHaveLength(1);
  expect(server.starts).toStrictEqual([
    { ...prepared.request, address: '127.0.0.1' },
  ]);
  expect(server.resolutions).toStrictEqual(['api.groq.com']);
  const [request] = server.requests;
  if (!request) {
    throw new Error('Expected observed POST');
  }
  expect(request).toMatchObject({
    method: 'POST',
    path: '/openai/v1/chat/completions',
    sni: 'api.groq.com',
    localAddress: '127.0.0.1',
    headers: {
      host: 'api.groq.com',
      authorization: 'Bearer ' + controls.credential,
      'content-type': 'application/json',
      'content-length': String(request.body.length),
    },
  });
  expect(request.headers['transfer-encoding']).toBeUndefined();
  expect(request.body.length).toBe(prepared.request.bodyBytes);
  expect(createHash('sha256').update(request.body).digest('hex')).toBe(
    prepared.request.bodySha256,
  );
  const body = groqBody.parse(JSON.parse(request.body.toString('utf8')));
  expect(body).toMatchObject({
    model: 'openai/gpt-oss-20b',
    stream: false,
    temperature: 0.6,
    top_p: 1,
    reasoning_effort: 'low',
    include_reasoning: false,
    max_completion_tokens: groqProfile.maxCompletionTokens,
    messages: [
      {
        role: 'system',
        content: prepared.expectedCapture.config?.systemInstruction,
      },
      { role: 'user', content: canonicalIngestionJson(controls.basis.input) },
    ],
  });
  expect(body.n ?? 1).toBe(1);
  expect(body).not.toHaveProperty('tools');
  const schema = body.response_format.json_schema.schema;
  expect(Object.keys(schema.properties).sort()).toEqual([
    'eligibility',
    'languages',
    'outcome',
    'reasons',
    'technical',
  ]);
  expect([...schema.required].sort()).toEqual(
    Object.keys(schema.properties).sort(),
  );
  const reason = z
    .object({
      items: z.looseObject({
        additionalProperties: z.literal(false),
        properties: z.record(z.string(), z.unknown()),
        required: z.array(z.string()),
      }),
    })
    .parse(schema.properties.reasons).items;
  expect(reason.required).toContain('directionId');
  expect(JSON.stringify(reason.properties.directionId)).toContain('"null"');
});

it('starts exactly once even when the authorization callback is invoked twice', async () => {
  const server = await listenForGroq(({ response }) => {
    response.end(completion(JSON.stringify(groundedWire)));
  });
  preventExternalDns();
  const { prepared, controls } = attempt(server.transport);
  const started: boolean[] = [];

  await runGroqScreeningAttempt(prepared, {
    ...controls,
    authorizeAndStart(start) {
      const permit = {
        signal: controls.signal,
        expiresAtMs: controls.executionDeadlineMs,
        isCurrent: () => true,
      };
      started.push(start(permit), start(permit));
      return Promise.resolve();
    },
  });
  expect(started).toStrictEqual([true, false]);
  expect(server.starts).toHaveLength(1);
  expect(server.requests).toHaveLength(1);
});

it.each([302, 429, 503])(
  'sends one POST for HTTP %i with no redirect or retry',
  async (status) => {
    const server = await listenForGroq(({ response }) => {
      response.writeHead(status, {
        location: '/must-not-follow',
        'retry-after': '5',
      });
      response.end();
    });
    preventExternalDns();
    const { prepared, controls } = attempt(server.transport);

    const result = await runGroqScreeningAttempt(prepared, controls);
    expect(result).toMatchObject({ kind: 'unresolved', usage: null });
    expect(server.starts).toHaveLength(1);
    expect(server.requests.map(({ path }) => path)).toStrictEqual([
      '/openai/v1/chat/completions',
    ]);
    if (status === 429) {
      expect(result.retryAfterMs).toBe(5_000);
    }
  },
);

it('does not send an HTTP request if certificate validation fails after start', async () => {
  const server = await listenForGroq(({ response }) => response.end());
  preventExternalDns();
  const unrelatedCa = rootCertificates[0];
  if (!unrelatedCa) {
    throw new Error('Expected the Node trust store to contain a CA');
  }
  const { prepared, controls } = attempt({
    ...server.transport,
    ca: unrelatedCa,
  });

  expect(await runGroqScreeningAttempt(prepared, controls)).toMatchObject({
    kind: 'unresolved',
    delivery: 'possible',
    usage: null,
  });
  expect(server.starts).toHaveLength(1);
  expect(server.requests).toHaveLength(0);
});

it.each(['body', 'headers'])(
  'rejects oversized response %s within one attempt',
  async (part) => {
    const server = await listenForGroq(({ response }) => {
      if (part === 'headers') {
        response.setHeader('x-synthetic-padding', 'x'.repeat(16 * 1024));
        response.end();
        return;
      }
      response.write(Buffer.alloc(128 * 1024, 120));
      response.end('x');
    });
    preventExternalDns();
    const { prepared, controls } = attempt(server.transport);

    expect(await runGroqScreeningAttempt(prepared, controls)).toMatchObject({
      kind: 'unresolved',
      usage: null,
    });
    expect(server.starts).toHaveLength(1);
    expect(server.requests).toHaveLength(1);
  },
);

it('keeps verified usage even when a completed decision is ungrounded', async () => {
  const invalid = structuredClone(groundedWire);
  const reason = invalid.reasons[0];
  if (!reason) {
    throw new Error('Expected frozen response evidence');
  }
  const server = await listenForGroq(({ response }) => {
    response.end(
      completion(
        JSON.stringify({
          ...invalid,
          reasons: [
            {
              ...reason,
              evidence: [
                {
                  field: 'description',
                  segmentId: 'd-1',
                  quote: 'SYNTHETIC_ABSENT_QUOTE',
                },
              ],
            },
          ],
        }),
      ),
    );
  });
  preventExternalDns();
  const { prepared, controls } = attempt(server.transport);

  const result = await runGroqScreeningAttempt(prepared, controls);
  expect(result).toMatchObject({
    kind: 'unresolved',
    usage,
    rawOutcome: 'maybe',
  });
  expect(result).not.toHaveProperty('decision');
  expect(server.requests).toHaveLength(1);
});

it('refuses another basis, stale authority, and an expired start', async () => {
  const server = await listenForGroq(({ response }) => response.end());
  preventExternalDns();
  const wrongBasis = attempt(server.transport);
  expect(
    await runGroqScreeningAttempt(wrongBasis.prepared, {
      ...wrongBasis.controls,
      basis: groqBasis(1),
    }),
  ).toMatchObject({ kind: 'unresolved', delivery: 'unsent' });
  expect(wrongBasis.authorize).not.toHaveBeenCalled();

  for (const expired of [false, true]) {
    const { prepared, controls } = attempt(server.transport);
    expect(
      await runGroqScreeningAttempt(prepared, {
        ...controls,
        authorizeAndStart(start) {
          expect(
            start({
              signal: controls.signal,
              expiresAtMs: expired
                ? controls.now()
                : controls.executionDeadlineMs,
              isCurrent: () => expired,
            }),
          ).toBe(false);
          return Promise.resolve();
        },
      }),
    ).toMatchObject({ kind: 'unresolved', delivery: 'unsent' });
  }
  expect(server.starts).toHaveLength(0);
  expect(server.requests).toHaveLength(0);
});

it.each([
  [
    'model',
    (request: adk.LlmRequest) => {
      request.model = 'jobscout-scripted-v2';
    },
  ],
  [
    'configuration',
    (request: adk.LlmRequest) => {
      request.config = {
        ...request.config,
        systemInstruction: 'Substituted instruction',
      };
    },
  ],
  [
    'response schema',
    (request: adk.LlmRequest) => {
      request.config = {
        ...request.config,
        responseSchema: { properties: {} },
      };
    },
  ],
  [
    'tools',
    (request: adk.LlmRequest) => {
      request.allowedTools = ['synthetic-unapproved-tool'];
    },
  ],
] as const)(
  'rejects a substituted ADK %s before authorization',
  async (_name, mutate) => {
    const server = await listenForGroq(({ response }) => response.end());
    preventExternalDns();
    const captures = observeAdk(mutate);
    const { prepared, controls, authorize } = attempt(server.transport);

    expect(await runGroqScreeningAttempt(prepared, controls)).toMatchObject({
      kind: 'unresolved',
      delivery: 'unsent',
    });
    expect(captures).toHaveLength(1);
    expect(authorize).not.toHaveBeenCalled();
    expect(server.starts).toHaveLength(0);
  },
);

it('cannot publish a late response after cancellation', async () => {
  const cancellation = new AbortController();
  const reply = Promise.withResolvers<() => void>();
  const server = await listenForGroq(({ response }) => {
    reply.resolve(() => response.end(completion(JSON.stringify(groundedWire))));
    cancellation.abort();
  });
  preventExternalDns();
  const nativeClose = vi.spyOn(adk.Runner.prototype, 'close');
  const { prepared, controls } = attempt(server.transport);

  const result = await runGroqScreeningAttempt(prepared, {
    ...controls,
    signal: cancellation.signal,
  });
  expect(result).toMatchObject({ kind: 'unresolved', delivery: 'possible' });
  expect(result).not.toHaveProperty('decision');
  expect(nativeClose).toHaveBeenCalledTimes(1);
  expect(server.starts).toHaveLength(1);
  const finish = await reply.promise;
  finish();
});

it('includes authorization wait in the deadline and disallows a late callback', async () => {
  const server = await listenForGroq(({ response }) => response.end());
  preventExternalDns();
  const { prepared, controls } = attempt(server.transport);
  const auth = Promise.withResolvers<undefined>();
  const startCallbacks: Parameters<
    GroqScreeningControls['authorizeAndStart']
  >[0][] = [];
  const executionDeadlineMs = controls.now() + 500;
  const run = runGroqScreeningAttempt(prepared, {
    ...controls,
    executionDeadlineMs,
    cleanupDeadlineMs: executionDeadlineMs + 250,
    authorizeAndStart(start) {
      startCallbacks.push(start);
      return auth.promise;
    },
  });
  try {
    const result = await run;
    expect(result).toMatchObject({ kind: 'unresolved', delivery: 'unsent' });
    expect(startCallbacks).toHaveLength(1);
    const [start] = startCallbacks;
    if (!start) {
      throw new Error('Expected to witness the authorization callback');
    }
    expect(
      start({
        signal: controls.signal,
        expiresAtMs: controls.now() + 1_000,
        isCurrent: () => true,
      }),
    ).toBe(false);
    expect(server.starts).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  } finally {
    auth.resolve(undefined);
  }
});

it('keeps verified usage and withholds a decision when the native iterator cannot close in time', async () => {
  const server = await listenForGroq(({ response }) => {
    response.end(completion(JSON.stringify(groundedWire)));
  });
  preventExternalDns();
  const teardown = Promise.withResolvers<undefined>();
  const original: unknown = Reflect.get(adk.Runner.prototype, 'close');
  if (typeof original !== 'function') {
    throw new Error('Pinned ADK runner cleanup is unavailable');
  }
  const close = vi
    .spyOn(adk.Runner.prototype, 'close')
    .mockImplementation(function (this: adk.Runner) {
      return teardown.promise.then(async () => {
        const closed: unknown = Reflect.apply(original, this, []);
        if (closed instanceof Promise) {
          await closed;
        }
      });
    });
  const { prepared, controls } = attempt(server.transport);
  const executionDeadlineMs = controls.now() + 450;
  try {
    const result = await runGroqScreeningAttempt(prepared, {
      ...controls,
      executionDeadlineMs,
      cleanupDeadlineMs: executionDeadlineMs + 250,
    });
    expect(result).toMatchObject({
      kind: 'unresolved',
      delivery: 'responded',
      usage,
      cleanup: 'uncertain',
    });
    expect(result).not.toHaveProperty('decision');
    expect(close).toHaveBeenCalledTimes(1);
    expect(server.requests).toHaveLength(1);
  } finally {
    teardown.resolve(undefined);
  }
});
