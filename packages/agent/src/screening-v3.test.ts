import { createHash } from 'node:crypto';
import * as adk from '@google/adk';
import {
  prepareScreeningContextV3,
  type ScreeningMemberV3,
} from '@job-scout/core';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildScreeningRequestV3,
  decodeScreeningResponseV3,
  runScreeningV3Offline,
  type ScreeningControlsV3,
  type ScreeningReplyV3,
} from './index.ts';
import { accepted, groqProfile } from './test-fixtures/b1/basis.ts';
import {
  api,
  authorization,
  direction,
  experience,
  facts,
  german,
  inert,
  profile,
  rule,
  skill,
  syntheticBasis,
  titles,
} from './test-fixtures/v3/inputs.ts';

const positive: ScreeningMemberV3 = {
  id: 'p1',
  outcome: 'worth_exploring',
  links: [
    {
      relation: 'supports',
      profileRefs: ['direction:api', 'experience:api'],
      refs: ['d-1'],
    },
  ],
  conditionRefs: [],
  critical: [],
  technical: [],
};
const germanPermission = {
  kind: 'work_countries',
  relation: 'allows',
  values: ['DE'],
  level: '',
  ref: 'd-1',
} as const;
const open: ScreeningMemberV3 = {
  id: 'p2',
  outcome: 'maybe',
  links: [{ relation: 'uncertain', profileRefs: ['rule:api'], refs: ['d-1'] }],
  conditionRefs: ['d-1'],
  critical: [germanPermission],
  technical: [],
};

function request(size: 1 | 2) {
  const bases =
    size === 1 ? [syntheticBasis(0)] : [syntheticBasis(0), syntheticBasis(1)];
  return accepted(
    buildScreeningRequestV3(
      accepted(prepareScreeningContextV3(profile, bases)),
      groqProfile,
    ),
  );
}

function response(...results: unknown[]): string {
  return JSON.stringify({ results });
}

function completion(text: string): ScreeningReplyV3 {
  return { kind: 'completion', parts: [{ text }] };
}

function runOptions(
  prepared: ReturnType<typeof request>,
  invoke: ScreeningControlsV3['invoke'],
): ScreeningControlsV3 {
  const now = () => performance.now();
  const start = now();
  return {
    request: prepared,
    invoke,
    signal: new AbortController().signal,
    now,
    deadlineMs: start + 1000,
    cleanupDeadlineMs: start + 1500,
  };
}

const positiveObservation = {
  id: 'p1',
  present: true,
  structuralValid: true,
  rawOutcome: 'worth_exploring',
  validation: { kind: 'ok', value: { outcome: 'worth_exploring' } },
};

it('correlates exact IDs and preserves only safely attributable siblings', () => {
  const prepared = request(2);
  const invalid = {
    ...open,
    links: [{ ...open.links[0], relation: 'similar' }],
  };
  const { critical: _required, ...missingKey } = open;
  const wrongEvidence = {
    ...open,
    links: [{ ...open.links[0], refs: ['d-2'] }],
  };
  expect(
    decodeScreeningResponseV3(prepared, response(open, positive)),
  ).toMatchObject({
    envelope: 'attributable',
    observations: [
      positiveObservation,
      {
        id: 'p2',
        present: true,
        structuralValid: true,
        rawOutcome: 'maybe',
        validation: { kind: 'ok', value: { outcome: 'maybe' } },
      },
    ],
  });
  const attributableCases = [
    {
      name: 'omitted participant',
      text: response(positive),
      present: false,
      structuralValid: false,
      rawOutcome: null,
    },
    {
      name: 'invalid relation',
      text: response(invalid, positive),
      present: true,
      structuralValid: false,
      rawOutcome: 'maybe',
    },
    {
      name: 'missing key',
      text: response(positive, missingKey),
      present: true,
      structuralValid: false,
      rawOutcome: 'maybe',
    },
    {
      name: 'peer-only evidence',
      text: response(wrongEvidence, positive),
      present: true,
      structuralValid: true,
      rawOutcome: 'maybe',
    },
    {
      name: 'unknown verdict',
      text: response(positive, { ...open, outcome: 'review' }),
      present: true,
      structuralValid: false,
      rawOutcome: null,
    },
  ];
  for (const { name, text, ...expected } of attributableCases) {
    const result = decodeScreeningResponseV3(prepared, text);
    expect(result, name).toMatchObject({
      envelope: 'attributable',
      observations: [positiveObservation, { id: 'p2', ...expected }],
    });
    expect(result.observations[1]?.validation?.kind, name).not.toBe('ok');
  }
  const valid = response(positive, open);
  const unsafe = [
    ['broken JSON', valid.slice(0, -1)],
    ['unexpected root', JSON.stringify([positive, open])],
    ['open root', JSON.stringify({ results: [positive, open], extra: true })],
    ['duplicate root key', '{"results":[],' + valid.slice(1)],
    [
      'escaped duplicate nested key',
      valid.replace('"id":"p2"', '"id":"p2","\\u0069d":"p2"'),
    ],
    ['missing ID', response(positive, { ...open, id: undefined })],
    ['foreign ID', response(positive, { ...open, id: 'P2' })],
    ['duplicate ID', response(positive, { ...open, id: 'p1' })],
  ];
  for (const [name, text] of unsafe) {
    if (text === undefined) {
      throw new Error('Missing unsafe response text');
    }
    const result = decodeScreeningResponseV3(prepared, text);
    expect(result, name).toMatchObject({
      envelope: 'unsafe',
      observations: [
        { id: 'p1', rawOutcome: null, structuralValid: false },
        { id: 'p2', rawOutcome: null, structuralValid: false },
      ],
    });
    expect(
      result.observations.every(({ validation }) => validation?.kind !== 'ok'),
      name,
    ).toBe(true);
  }
});

it('keeps Germany work permission separate from unknown authorization', () => {
  const prepared = request(2);
  const germanDecision = decodeScreeningResponseV3(
    prepared,
    response(open, positive),
  ).observations[1];
  expect(germanDecision).toMatchObject({
    rawOutcome: 'maybe',
    validation: {
      kind: 'ok',
      value: {
        outcome: 'maybe',
        authorization,
        critical: [{ ...germanPermission, level: null }],
      },
    },
  });
  if (germanDecision?.validation?.kind !== 'ok') {
    throw new Error('Expected reviewable German authorization');
  }
  expect(
    germanDecision.validation.value.sourceFacts.find(
      ({ kind }) => kind === 'work_location',
    ),
  ).toMatchObject({ value: { kind: 'countries', values: ['DE'] } });
  const reasons = germanDecision.validation.value.reasons.join('\n');
  expect(reasons).toContain(german);
  expect(reasons).toMatch(
    /(?:German(?:y)?|\bDE\b).*unknown|unknown.*(?:German(?:y)?|\bDE\b)/iu,
  );
  expect(reasons).not.toMatch(
    /authorized to work in Germany|not authorized to work in Germany/iu,
  );

  const falseAuthority = {
    ...open,
    critical: [
      {
        ...germanPermission,
        kind: 'work_authorization',
        relation: 'authorized',
      },
    ],
  };
  const falseConflict = {
    ...open,
    outcome: 'skip',
    links: [
      {
        relation: 'conflicts',
        profileRefs: ['rule:api'],
        refs: ['d-1'],
      },
    ],
    critical: [{ ...germanPermission, relation: 'only' }],
  };
  for (const [wire, rawOutcome, structuralValid] of [
    [falseAuthority, 'maybe', false],
    [falseConflict, 'skip', true],
  ] as const) {
    const decoded = decodeScreeningResponseV3(
      prepared,
      response(wire, positive),
    );
    expect(decoded).toMatchObject({
      envelope: 'attributable',
      observations: [
        positiveObservation,
        {
          id: 'p2',
          structuralValid,
          rawOutcome,
          validation: { kind: 'unresolved' },
        },
      ],
    });
    const observed = decoded.observations[1]?.factualEvidence;
    if (structuralValid) {
      expect(observed).toContainEqual({
        claim: falseConflict.critical[0],
        disposition: 'unsupported',
      });
    } else {
      expect(observed).toContainEqual({ disposition: 'unavailable' });
    }
  }
  const supportedPermissionConflict = decodeScreeningResponseV3(
    prepared,
    response({ ...falseConflict, critical: [germanPermission] }, positive),
  );
  expect(supportedPermissionConflict).toMatchObject({
    envelope: 'attributable',
    observations: [
      positiveObservation,
      {
        id: 'p2',
        present: true,
        structuralValid: true,
        rawOutcome: 'skip',
        validation: { kind: 'unresolved' },
      },
    ],
  });
  expect(
    supportedPermissionConflict.observations[1]?.factualEvidence,
  ).toContainEqual({
    claim: germanPermission,
    disposition: 'verified',
  });
});

function observeModel(mutate?: (request: adk.LlmRequest) => void) {
  const captures: {
    request: adk.LlmRequest;
    stream: boolean | undefined;
    agent: adk.LlmAgent;
    responses: adk.LlmResponse[];
  }[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(
    adk.LlmAgent.prototype,
    'canonicalModel',
  );
  const observed = new WeakSet<adk.BaseLlm>();
  vi.spyOn(adk.LlmAgent.prototype, 'canonicalModel', 'get').mockImplementation(
    function (this: adk.LlmAgent) {
      const model: unknown = descriptor?.get?.call(this);
      if (!adk.isBaseLlm(model)) {
        throw new Error('Expected actual ADK model');
      }
      if (!observed.has(model)) {
        observed.add(model);
        const generate = model.generateContentAsync.bind(model);
        vi.spyOn(model, 'generateContentAsync').mockImplementation(
          (request, stream, signal) => {
            mutate?.(request);
            const responses: adk.LlmResponse[] = [];
            captures.push({
              request: structuredClone(request),
              stream,
              agent: this,
              responses,
            });
            const iterator = generate(request, stream, signal);
            const next = iterator.next.bind(iterator);
            vi.spyOn(iterator, 'next').mockImplementation(async (...args) => {
              const step = await next(...args);
              if (!step.done) {
                responses.push(step.value);
              }
              return step;
            });
            return iterator;
          },
        );
      }
      return model;
    },
  );
  return captures;
}

function observeStockRuns(
  beforeTermination?: (runIndex: number) => Promise<void>,
) {
  const runs: {
    terminalTexts: (string | undefined)[];
    terminated: boolean;
    release: () => Promise<unknown>;
  }[] = [];
  vi.spyOn(adk.InMemoryRunner.prototype, 'runAsync').mockImplementation(
    function (this: adk.InMemoryRunner, options) {
      const iterator = adk.Runner.prototype.runAsync.call(this, options);
      const next = iterator.next.bind(iterator);
      const finish = iterator.return.bind(iterator);
      const index = runs.length;
      const terminalTexts: (string | undefined)[] = [];
      const observation = {
        terminalTexts,
        terminated: false,
        release: () => finish(undefined),
      };
      runs.push(observation);
      const advance = async (step: () => ReturnType<typeof next>) => {
        if (observation.terminalTexts.length > 0) {
          await beforeTermination?.(index);
        }
        const result = await step();
        if (result.done) {
          observation.terminated = true;
        } else if (
          adk.isFinalResponse(result.value) &&
          result.value.content?.role === 'model'
        ) {
          observation.terminalTexts.push(result.value.content.parts?.[0]?.text);
        }
        return result;
      };
      vi.spyOn(iterator, 'next').mockImplementation((...args) =>
        advance(() => next(...args)),
      );
      vi.spyOn(iterator, 'return').mockImplementation((value) =>
        advance(() => finish(value)),
      );
      return iterator;
    },
  );
  return runs;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const string = { type: 'string' } as const;
function array<T>(items: T) {
  return { type: 'array', items };
}
function object<T extends Record<string, unknown>>(properties: T) {
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}
const wireSchema = object({
  results: array(
    object({
      id: string,
      outcome: { ...string, enum: ['worth_exploring', 'maybe', 'skip'] },
      links: array(
        object({
          relation: string,
          profileRefs: array(string),
          refs: array(string),
        }),
      ),
      conditionRefs: array(string),
      critical: array(
        object({
          kind: string,
          relation: string,
          values: array(string),
          level: string,
          ref: string,
        }),
      ),
      technical: array(
        object({
          name: string,
          role: string,
          requirement: string,
          polarity: string,
          ref: string,
        }),
      ),
    }),
  ),
});

function orderedSchema(value: unknown, strict = false): unknown {
  const scalar = z.strictObject({
    type: z.string(),
    enum: z.array(z.string()).optional(),
  });
  const node = z
    .union([
      scalar,
      z.strictObject({ type: z.string(), items: z.unknown() }),
      z.strictObject({
        type: z.string(),
        properties: z.record(z.string(), z.unknown()),
        required: z.array(z.string()),
        additionalProperties: z.literal(false).optional(),
        propertyOrdering: z.array(z.string()).optional(),
      }),
    ])
    .parse(value);
  const type = node.type.toLowerCase();
  if ('properties' in node) {
    if (strict) {
      expect(node.additionalProperties).toBe(false);
    }
    return {
      type,
      required: node.required.toSorted(),
      properties: Object.fromEntries(
        Object.entries(node.properties).map(([key, child]) => [
          key,
          orderedSchema(child, strict),
        ]),
      ),
    };
  }
  if ('items' in node) {
    return { type, items: orderedSchema(node.items, strict) };
  }
  return node.enum ? { type, enum: node.enum.toSorted() } : { type };
}

const textPart = z.object({ text: z.string() });
const userMessage = z.object({
  contents: z.tuple([
    z.strictObject({
      role: z.literal('user'),
      parts: z.tuple([textPart]),
    }),
  ]),
});
const bodySchema = z.strictObject({
  model: z.literal('openai/gpt-oss-20b'),
  stream: z.literal(false),
  n: z.literal(1),
  temperature: z.literal(0.6),
  top_p: z.literal(1),
  reasoning_effort: z.literal('low'),
  include_reasoning: z.literal(false),
  max_completion_tokens: z.literal(192),
  messages: z.tuple([
    z.strictObject({ role: z.literal('system'), content: z.string().min(1) }),
    z.strictObject({ role: z.literal('user'), content: z.string().min(1) }),
  ]),
  response_format: z.strictObject({
    type: z.literal('json_schema'),
    json_schema: z.strictObject({
      name: z.literal('screening_v3'),
      strict: z.literal(true),
      schema: z.unknown(),
    }),
  }),
});

function expectedInput(size: 1 | 2) {
  const vacancies = [
    {
      id: 'p1',
      coverage: 'full_as_supplied',
      segments: [
        { field: 'title', segmentId: 'title', text: titles[0] },
        { field: 'description', segmentId: 'd-1', text: api },
        { field: 'description', segmentId: 'd-2', text: inert },
      ],
      facts: [
        {
          kind: 'work_location',
          segmentId: 'work-location',
          value: { kind: 'unknown' },
        },
        ...facts,
      ],
    },
    {
      id: 'p2',
      coverage: 'full_as_supplied',
      segments: [
        { field: 'title', segmentId: 'title', text: titles[1] },
        { field: 'description', segmentId: 'd-1', text: german },
      ],
      facts: [
        {
          kind: 'work_location',
          segmentId: 'work-location',
          value: { kind: 'countries', values: ['DE'] },
        },
        ...facts,
      ],
    },
  ];
  return {
    profile: {
      directions: { primary: [direction], additional: [] },
      experience: [experience],
      work: {
        country: 'PL',
        arrangements: ['remote'],
        authorization,
        employment: ['full_time'],
        hybridEligible: null,
      },
      transferableSkills: [skill],
      seniorities: [],
      languages: [],
      hardConstraints: [rule],
      softPreferences: [],
    },
    profileRefs: ['direction:api', 'experience:api', 'skill:1', 'rule:api'],
    vacancies: vacancies.slice(0, size),
  };
}

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

it('observes one exact bounded ADK invocation per admitted envelope', async () => {
  const captures = observeModel();
  const stockRuns = observeStockRuns();
  const hashes = [];
  for (const size of [1, 2] as const) {
    const prepared = request(size);
    const reply = size === 1 ? response(positive) : response(open, positive);
    const invoke = vi
      .fn<ScreeningControlsV3['invoke']>()
      .mockResolvedValue(completion(reply));
    const result = await runScreeningV3Offline(runOptions(prepared, invoke));
    const call = invoke.mock.calls[0]?.[0];
    const captured = captures[size - 1];
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(captures).toHaveLength(size);
    expect(stockRuns).toHaveLength(size);
    expect(stockRuns[size - 1]).toMatchObject({
      terminalTexts: [reply],
      terminated: true,
    });
    if (!call || !captured) {
      throw new Error('Missing real BaseLlm and responder observations');
    }
    const body = bodySchema.parse(JSON.parse(call.strictBody));
    const user = userMessage.parse(captured.request).contents[0].parts[0].text;
    expect(body.messages[1].content).toBe(user);
    const expected = expectedInput(size);
    const input = z
      .strictObject({
        profile: z.unknown(),
        vacancies: z.array(z.unknown()),
        profileRefs: z.array(z.string()),
      })
      .parse(JSON.parse(user));
    expect(input.profile).toStrictEqual(expected.profile);
    expect(input.profileRefs.toSorted()).toEqual(
      expected.profileRefs.toSorted(),
    );
    expect(input.vacancies).toStrictEqual(expected.vacancies);
    expect(captured.stream).toBe(false);
    expect(captured.request.model).toBe('openai/gpt-oss-20b');
    expect(captured.request.toolsDict).toStrictEqual({});
    expect(captured.request.allowedTools ?? []).toStrictEqual([]);
    expect(captured.request.previousInteractionId).toBeUndefined();
    expect(
      Object.values(captured.request.liveConnectConfig).every(
        (value) => value === undefined,
      ),
    ).toBe(true);
    expect(captured.agent.tools).toEqual([]);
    const instruction = body.messages[0].content;
    expect(captured.request.config?.systemInstruction).toBe(instruction);
    expect(captured.agent.instruction).toBe(instruction);
    expect(instruction).not.toContain(inert);
    // Test stable wire identifiers. The instruction's semantic adequacy is reviewed separately.
    for (const token of [
      /\bworth_exploring\b/u,
      /\bmaybe\b/u,
      /\bskip\b/u,
      /\bresults\b/u,
      /\bIDs?\b/iu,
      /\bprofileRefs\b/u,
      /\brefs\b/u,
    ]) {
      expect(instruction).toMatch(token);
    }
    expect(prepared.instructionVersion).toMatch(/v3/u);
    expect(captured.request.config?.responseMimeType).toBe('application/json');
    expect(orderedSchema(captured.request.config?.responseSchema)).toEqual(
      orderedSchema(wireSchema),
    );
    expect(
      orderedSchema(body.response_format.json_schema.schema, true),
    ).toEqual(orderedSchema(wireSchema));
    expect(captured.request.config?.temperature ?? 0.6).toBe(0.6);
    expect(captured.request.config?.topP ?? 1).toBe(1);
    expect(captured.request.config?.maxOutputTokens ?? 192).toBe(192);
    const configKeys = Object.keys(captured.request.config ?? {});
    expect(
      configKeys.filter(
        (key) =>
          ![
            'systemInstruction',
            'responseMimeType',
            'responseSchema',
            'labels',
            'temperature',
            'topP',
            'maxOutputTokens',
          ].includes(key),
      ),
    ).toEqual([]);
    expect(captured.responses).toHaveLength(1);
    const observedConfig: unknown = JSON.parse(
      JSON.stringify(captured.request.config),
    );
    expect(JSON.parse(call.canonicalCapture)).toStrictEqual({
      model: captured.request.model,
      stream: false,
      contents: captured.request.contents,
      config: observedConfig,
    });
    expect(prepared).toMatchObject({
      captureBytes: Buffer.byteLength(call.canonicalCapture, 'utf8'),
      captureHash: digest(call.canonicalCapture),
      bodyBytes: Buffer.byteLength(call.strictBody, 'utf8'),
      bodyHash: digest(call.strictBody),
    });
    expect(prepared.requestHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(prepared.captureBytes).toBeLessThanOrEqual(48 * 1024);
    expect(prepared.bodyBytes).toBeLessThanOrEqual(64 * 1024);
    // Both projections carry the same instruction and user JSON strings once.
    const tokenDigitsRemaining =
      String(Number.MAX_SAFE_INTEGER).length -
      String(groqProfile.maxCompletionTokens).length;
    expect(
      prepared.bodyBytes - prepared.captureBytes + tokenDigitsRemaining,
    ).toBeLessThanOrEqual(16 * 1024);
    expect(result).toMatchObject({
      disposition: 'completed',
      cleanup: 'closed',
      completion: 'evidenced',
      requestHash: prepared.requestHash,
      captureHash: prepared.captureHash,
      decoded: {
        observations:
          size === 1
            ? [positiveObservation]
            : [
                positiveObservation,
                {
                  id: 'p2',
                  validation: { kind: 'ok', value: { outcome: 'maybe' } },
                },
              ],
      },
    });
    expect(request(size)).toMatchObject({
      requestHash: prepared.requestHash,
      bodyHash: prepared.bodyHash,
    });
    hashes.push(prepared.requestHash);
  }
  expect(new Set(hashes).size).toBe(2);
  const reversed = accepted(
    buildScreeningRequestV3(
      accepted(
        prepareScreeningContextV3(profile, [
          syntheticBasis(1),
          syntheticBasis(0),
        ]),
      ),
      groqProfile,
    ),
  );
  expect(hashes).not.toContain(reversed.requestHash);
});

it('rejects a mismatch in the actual capture before calling the responder', async () => {
  const captures = observeModel((request) => {
    if (!request.config) {
      throw new Error('Missing actual ADK config');
    }
    request.config.systemInstruction = 'Unadmitted synthetic instruction';
  });
  const invoke = vi
    .fn<ScreeningControlsV3['invoke']>()
    .mockResolvedValue(completion(response(positive)));
  const result = await runScreeningV3Offline(runOptions(request(1), invoke));
  expect(captures).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    disposition: 'capture_mismatch',
    decoded: null,
  });
});

it('defers a safe input whose material UTF-8 context exceeds the capture budget', () => {
  const material = Array.from(
    { length: 205 },
    (_, index) =>
      'Requirement ' +
      String(index + 1) +
      ' for synthetic locale: ' +
      '界'.repeat(78) +
      '.',
  ).join('\n\n');
  expect(material.length).toBeLessThan(48 * 1024);
  expect(Buffer.byteLength(material, 'utf8')).toBeGreaterThan(48 * 1024);
  const context = prepareScreeningContextV3(profile, [
    syntheticBasis(0, material),
  ]);
  if (context.kind === 'ok') {
    expect(buildScreeningRequestV3(context.value, groqProfile)).toMatchObject({
      kind: 'unresolved',
    });
  } else {
    expect(context).toMatchObject({ kind: 'unresolved' });
  }
});

it('separates refused, absent, failed and unusable responder completions', async () => {
  const captured = observeModel();
  const prepared = request(1);
  const unreadable = {
    get text(): string {
      throw new Error('Unreadable synthetic text');
    },
  };
  const cases: {
    reply: ScreeningReplyV3;
    disposition: string;
    completion: string;
  }[] = [
    {
      reply: { kind: 'refused' },
      disposition: 'refused',
      completion: 'unproven',
    },
    {
      reply: { kind: 'no_completion' },
      disposition: 'no_completion',
      completion: 'unproven',
    },
    {
      reply: { kind: 'completion', parts: [] },
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
    {
      reply: completion(''),
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
    {
      reply: completion('ä'.repeat(32_769)),
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
    {
      reply: { kind: 'completion', parts: [unreadable] },
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
    {
      reply: {
        kind: 'completion',
        parts: [{ text: response(positive), thought: true }],
      },
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
    {
      reply: {
        kind: 'completion',
        parts: [{ functionCall: { name: 'synthetic_noop', args: {} } }],
      },
      disposition: 'invalid_completion',
      completion: 'evidenced',
    },
  ];
  for (const { reply, ...expected } of cases) {
    const invoke = vi
      .fn<ScreeningControlsV3['invoke']>()
      .mockResolvedValue(reply);
    const result = await runScreeningV3Offline(runOptions(prepared, invoke));
    expect(result).toMatchObject(expected);
    expect(
      result.decoded?.observations.some(
        (entry) => entry.validation?.kind === 'ok',
      ) ?? false,
    ).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  }
  const invoke = vi
    .fn<ScreeningControlsV3['invoke']>()
    .mockRejectedValue(new Error('Synthetic responder failure'));
  expect(
    await runScreeningV3Offline(runOptions(prepared, invoke)),
  ).toMatchObject({
    disposition: 'responder_failed',
    completion: 'unproven',
    decoded: null,
  });
  expect(captured).toHaveLength(cases.length + 1);
  expect(captured.flatMap(({ responses }) => responses)).toEqual([]);
});

it('cuts off cancellation and timeouts without accepting a late reply', async () => {
  vi.useFakeTimers();
  const prepared = request(1);
  const preAborted = vi.fn<ScreeningControlsV3['invoke']>();
  expect(
    await runScreeningV3Offline({
      ...runOptions(prepared, preAborted),
      signal: AbortSignal.abort(),
    }),
  ).toMatchObject({
    disposition: 'cancelled',
    cleanup: 'not_started',
    decoded: null,
  });
  expect(preAborted).not.toHaveBeenCalled();

  const stockRuns = observeStockRuns();
  for (const disposition of ['cancelled', 'timeout'] as const) {
    const entered = Promise.withResolvers<AbortSignal>();
    const delayed = Promise.withResolvers<ScreeningReplyV3>();
    const controller = new AbortController();
    const invoke = vi.fn<ScreeningControlsV3['invoke']>(({ signal }) => {
      entered.resolve(signal);
      return delayed.promise;
    });
    const run = runScreeningV3Offline({
      ...runOptions(prepared, invoke),
      signal: controller.signal,
    });
    try {
      const signal = await Promise.race([
        entered.promise,
        run.then(() => null),
      ]);
      expect(signal?.aborted).toBe(false);
      if (disposition === 'cancelled') {
        controller.abort();
      }
      await vi.advanceTimersByTimeAsync(1500);
      const returned = await run;
      const snapshot = structuredClone(returned);
      expect(returned).toMatchObject({ disposition, decoded: null });
      expect(signal?.aborted).toBe(true);
      expect(invoke).toHaveBeenCalledTimes(1);
      delayed.resolve(completion(response(positive)));
      await vi.advanceTimersByTimeAsync(0);
      expect(returned).toStrictEqual(snapshot);
      expect(stockRuns.at(-1)?.terminalTexts).toEqual([]);
    } finally {
      delayed.resolve({ kind: 'no_completion' });
    }
  }
});

it('withholds a valid completion when native teardown cannot be proved', async () => {
  vi.useFakeTimers();
  const prepared = request(1);
  const hold = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<boolean>();
  // Fault the operation after the stock iterator has delivered the valid terminal event.
  const runs = observeStockRuns(async (runIndex) => {
    if (runIndex === 0) {
      throw new Error('Synthetic iterator termination failure');
    }
    entered.resolve(true);
    await hold.promise;
  });
  const reply = response(positive);
  const invoke = vi
    .fn<ScreeningControlsV3['invoke']>()
    .mockResolvedValue(completion(reply));
  try {
    const failed = await runScreeningV3Offline(runOptions(prepared, invoke));
    expect(failed.cleanup).toBe('failed');
    expect(failed.decoded?.observations[0]?.validation?.kind).not.toBe('ok');
    expect(runs[0]).toMatchObject({
      terminalTexts: [reply],
      terminated: false,
    });

    const pending = runScreeningV3Offline(runOptions(prepared, invoke));
    expect(
      await Promise.race([entered.promise, pending.then(() => false)]),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    const unconfirmed = await pending;
    expect(unconfirmed.cleanup).toBe('unconfirmed');
    expect(unconfirmed.decoded?.observations[0]?.validation?.kind).not.toBe(
      'ok',
    );
    expect(runs[1]).toMatchObject({
      terminalTexts: [reply],
      terminated: false,
    });
  } finally {
    hold.resolve(true);
    await Promise.all(runs.map(({ release }) => release()));
  }
});
