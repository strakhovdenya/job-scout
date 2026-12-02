import { readFileSync } from 'node:fs';
import * as adk from '@google/adk';
import {
  canonicalIngestionJson,
  hashIngestionJson,
  prepareScreeningBasis,
  preScreenVacancy,
  screeningVacancyInputSchema,
  type ModelScreeningResultV2,
  type Result,
  type ScreeningBasisV1,
} from '@job-scout/core';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildScreeningRequest,
  buildScreeningRequestV2,
  runScriptedScreeningV2,
  type ScriptStep,
} from './index.ts';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Expected accepted Agent boundary: ' + result.problem.code);
  }
  return result.value;
}

const scopeInput = z
  .object({
    cases: z.array(
      z.object({ caseId: z.string(), vacancy: screeningVacancyInputSchema }),
    ),
  })
  .parse(fixture('scope.inputs.json'))
  .cases.find(({ caseId }) => caseId === 'scope-accounting');
if (!scopeInput) {
  throw new Error('Missing historical scope observation');
}
const { vacancy } = scopeInput;
const profile = fixture('profile.json');
const countryQuote =
  'Work is permitted only from France or Spain. No other work countries are allowed.';
const scopeQuote =
  'Your sole primary duties are preparing statutory accounts and reconciling general ledger accounts.';

function countryBasis() {
  const observation = vacancy.observation;
  return accepted(
    prepareScreeningBasis(profile, {
      revision: vacancy.revision,
      observation: {
        ...observation,
        content: {
          ...observation.content,
          title: 'Vacancy',
          description: {
            coverage: 'full_as_supplied',
            format: 'text',
            original: countryQuote,
            text: countryQuote,
          },
          workLocation: { kind: 'countries', values: ['FR', 'ES'] },
        },
      },
    }),
  );
}

function skip(quote: string, summary: string): ModelScreeningResultV2 {
  return {
    outcome: 'skip',
    reasons: [
      {
        kind: 'negative_relevance',
        directionId: null,
        summary,
        evidence: [{ field: 'description', segmentId: 'd-1', quote }],
      },
    ],
    technical: [],
    languages: [],
    eligibility: [],
  };
}

function response(wire: ModelScreeningResultV2, delayMs = 0): ScriptStep {
  return { kind: 'text', delayMs, text: JSON.stringify(wire), usage: null };
}

function options(
  basis: ScreeningBasisV1,
  step: ScriptStep,
): Parameters<typeof runScriptedScreeningV2>[0] {
  return {
    request: accepted(buildScreeningRequestV2(basis)),
    basis,
    script: { schemaVersion: 2, steps: [step] },
    signal: new AbortController().signal,
    now: () => 0,
    executionDeadlineMs: 2000,
    cleanupDeadlineMs: 2250,
  };
}

interface Capture {
  request: adk.LlmRequest;
  stream: boolean | undefined;
}

function observeModel(
  beforeGenerate?: (request: adk.LlmRequest) => void,
): Capture[] {
  const captures: Capture[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(
    adk.LlmAgent.prototype,
    'canonicalModel',
  );
  if (!descriptor?.get) {
    throw new Error('Expected pinned ADK model accessor');
  }
  const observed = new WeakSet<adk.BaseLlm>();
  vi.spyOn(adk.LlmAgent.prototype, 'canonicalModel', 'get').mockImplementation(
    function (this: adk.LlmAgent) {
      const model: unknown = descriptor.get?.call(this);
      if (!adk.isBaseLlm(model)) {
        throw new Error('Expected actual ADK model');
      }
      if (!observed.has(model)) {
        observed.add(model);
        const generate = model.generateContentAsync.bind(model);
        vi.spyOn(model, 'generateContentAsync').mockImplementation(
          (request, stream, signal) => {
            beforeGenerate?.(request);
            captures.push({ request: structuredClone(request), stream });
            return generate(request, stream, signal);
          },
        );
      }
      return model;
    },
  );
  return captures;
}

afterEach(() => {
  vi.restoreAllMocks();
});

function formerlyExcluded() {
  return [
    {
      basis: countryBasis(),
      v1: 'hard_conflict',
      wire: skip(
        countryQuote,
        'The exclusive work countries conflict with the configured work country constraint.',
      ),
    },
    {
      basis: accepted(prepareScreeningBasis(profile, vacancy)),
      v1: 'professional_out_of_scope',
      wire: skip(
        scopeQuote,
        'The stated primary work is accounting and does not use the active engineering directions.',
      ),
    },
  ];
}

it('characterizes both historical exclusions on the same observations', () => {
  for (const { basis, v1 } of formerlyExcluded()) {
    expect(accepted(preScreenVacancy(basis)).kind).toBe(v1);
  }
});

it('runs one exact v2 invocation without semantic pre-exclusion', async () => {
  const captured = observeModel();
  const close = vi.spyOn(adk.Runner.prototype, 'close');
  for (const [index, { basis, wire }] of formerlyExcluded().entries()) {
    const run = options(basis, response(wire));
    const { admission } = run.request;
    const historical = accepted(buildScreeningRequest(basis)).admission;
    expect(admission.basis).toStrictEqual(basis.identity);
    expect(admission.instructionVersion).not.toBe(
      historical.instructionVersion,
    );
    expect(admission.envelope.model).not.toBe(historical.envelope.model);
    expect(admission.envelope.config.systemInstruction).not.toBe(
      historical.envelope.config.systemInstruction,
    );
    expect(admission.requestHash).not.toBe(historical.requestHash);

    const result = await runScriptedScreeningV2(run);
    expect(result).toMatchObject({
      kind: 'accepted',
      requestHash: admission.requestHash,
      decision: {
        contractVersion: 2,
        outcome: 'skip',
        basis: basis.identity,
        reasons: wire.reasons.map(({ kind, directionId, evidence }) => ({
          kind,
          directionId,
          evidence,
        })),
      },
      telemetry: {
        modelCalls: 1,
        scriptStarts: 1,
        capturedRequestHash: admission.requestHash,
        rawOutcome: 'skip',
        completion: 'schema_valid',
        cleanup: 'closed',
      },
    });
    expect(captured).toHaveLength(index + 1);
    expect(close).toHaveBeenCalledTimes(index + 1);
    const observed = captured[index];
    if (!observed) {
      throw new Error('Missing actual ADK invocation');
    }
    const { request, stream } = observed;
    const envelope = {
      model: request.model,
      stream,
      contents: request.contents,
      config: request.config,
    };
    expect(stream).toBe(false);
    expect(request.toolsDict).toStrictEqual({});
    expect(request.allowedTools ?? []).toStrictEqual([]);
    expect(request.previousInteractionId).toBeUndefined();
    expect(
      Object.values(request.liveConnectConfig).every(
        (value) => value === undefined,
      ),
    ).toBe(true);
    expect(canonicalIngestionJson(envelope)).toBe(
      canonicalIngestionJson(admission.envelope),
    );
    expect(hashIngestionJson(envelope)).toBe(admission.requestHash);
    expect(Buffer.byteLength(canonicalIngestionJson(envelope))).toBe(
      admission.requestBytes,
    );
    expect(admission.requestBytes).toBeLessThanOrEqual(48 * 1024);
    expect(request.contents).toStrictEqual([
      { role: 'user', parts: [{ text: canonicalIngestionJson(basis.input) }] },
    ]);
    expect(request.config?.responseMimeType).toBe('application/json');
    const schema = z
      .object({
        properties: z.looseObject({
          outcome: z.object({ enum: z.array(z.string()) }),
          reasons: z.object({
            items: z.object({
              properties: z.object({
                kind: z.object({ enum: z.array(z.string()) }),
              }),
            }),
          }),
        }),
      })
      .parse(request.config?.responseSchema);
    const { properties } = schema;
    expect(Object.keys(properties).sort()).toEqual([
      'eligibility',
      'languages',
      'outcome',
      'reasons',
      'technical',
    ]);
    expect(new Set(properties.outcome.enum)).toEqual(
      new Set(['worth_exploring', 'maybe', 'skip']),
    );
    expect(new Set(properties.reasons.items.properties.kind.enum)).toEqual(
      new Set(['positive_match', 'uncertainty', 'negative_relevance']),
    );
  }
});

it('rejects another recognized basis and copied admission before ADK', async () => {
  const captures = observeModel();
  const run = options(
    countryBasis(),
    response(
      skip(
        countryQuote,
        'Work location conflicts with the configured countries.',
      ),
    ),
  );
  const another = countryBasis();
  expect(another.identity).toStrictEqual(run.basis.identity);

  for (const changed of [
    { ...run, basis: another },
    { ...run, request: { ...run.request } },
  ]) {
    expect(await runScriptedScreeningV2(changed)).toMatchObject({
      kind: 'unresolved',
      problem: { code: 'binding_mismatch' },
      telemetry: { modelCalls: 0, scriptStarts: 0, cleanup: 'not_started' },
    });
  }
  expect(captures).toHaveLength(0);
});

it('blocks unexpected captured ADK controls before the script starts', async () => {
  const captures = observeModel((request) => {
    request.previousInteractionId = 'synthetic-unauthorized-continuation';
  });
  const run = options(
    countryBasis(),
    response(skip(countryQuote, 'The work country constraint conflicts.')),
  );
  const result = await runScriptedScreeningV2(run);
  expect(result).toMatchObject({
    kind: 'unresolved',
    telemetry: {
      scriptStarts: 0,
      capturedRequestHash: null,
      rawOutcome: null,
      cleanup: 'closed',
    },
  });
  expect(result).not.toHaveProperty('decision');
  expect(captures).toHaveLength(1);
});

it('keeps cancelled, failed and tool-requesting scripts unresolved', async () => {
  const captures = observeModel();
  const abort = new AbortController();
  const cancelled = options(
    countryBasis(),
    response(skip(countryQuote, 'The work country constraint conflicts.')),
  );
  abort.abort();
  expect(
    await runScriptedScreeningV2({ ...cancelled, signal: abort.signal }),
  ).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'cancelled' },
    telemetry: { modelCalls: 0, scriptStarts: 0 },
  });
  expect(captures).toHaveLength(0);

  const errorMarker = 'SYNTHETIC_A2_ERROR_395';
  const failure: ScriptStep = {
    kind: 'failure',
    delayMs: 0,
    detail: errorMarker,
  };
  const tool: ScriptStep = {
    kind: 'tool_call',
    delayMs: 0,
    name: 'read-local-file',
  };
  for (const step of [failure, tool]) {
    const result = await runScriptedScreeningV2(options(countryBasis(), step));
    expect(result).toMatchObject({
      kind: 'unresolved',
      telemetry: {
        modelCalls: 1,
        scriptStarts: 1,
        rawOutcome: null,
        cleanup: 'closed',
      },
    });
    expect(result).not.toHaveProperty('decision');
    expect(JSON.stringify(result)).not.toContain(errorMarker);
  }
  expect(captures).toHaveLength(2);
});

it('never accepts a completed response when runner cleanup fails', async () => {
  const captures = observeModel();
  const marker = 'SYNTHETIC_A2_CLEANUP_FAILURE';
  vi.spyOn(adk.Runner.prototype, 'close').mockRejectedValueOnce(
    new Error(marker),
  );
  const run = options(
    countryBasis(),
    response(skip(countryQuote, 'The work country constraint conflicts.')),
  );
  const result = await runScriptedScreeningV2(run);
  expect(result).toMatchObject({
    kind: 'unresolved',
    telemetry: {
      modelCalls: 1,
      scriptStarts: 1,
      rawOutcome: 'skip',
      completion: 'schema_valid',
      cleanup: 'failed',
    },
  });
  expect(result).not.toHaveProperty('decision');
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(captures).toHaveLength(1);
});

it('cancels work that reached ADK before accepting a delayed response', async () => {
  const control = new AbortController();
  const captures = observeModel(() => {
    queueMicrotask(() => {
      control.abort();
    });
  });
  const responseStep = response(
    skip(countryQuote, 'The work country constraint conflicts.'),
    1000,
  );
  const result = await runScriptedScreeningV2({
    ...options(countryBasis(), responseStep),
    signal: control.signal,
  });
  expect(captures).toHaveLength(1);
  expect(result).toMatchObject({
    kind: 'unresolved',
    problem: { code: 'cancelled' },
    telemetry: { rawOutcome: null, cleanup: 'closed' },
  });
  expect(result).not.toHaveProperty('decision');
});
