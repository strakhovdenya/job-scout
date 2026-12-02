import { z } from 'zod';
import { setTimeout as wait } from 'node:timers/promises';
import {
  BaseLlm,
  InMemoryRunner,
  LlmAgent,
  setLogger,
  StreamingMode,
  type BaseLlmConnection,
  type Event,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import {
  modelScreeningResultSchema,
  safeScreeningText,
  screeningDecisionSchema,
  screeningEligibilityClaimSchema,
  screeningHash,
  screeningInt,
  screeningLanguageClaimSchema,
  screeningOutcomeSchema,
  screeningProblemSchema,
  screeningRequirementClaimSchema,
  validateScreeningDecision,
  type ModelScreeningResultV1,
  type ProblemCode,
  type Result,
} from '@job-scout/core';
import {
  capturedRequestHash,
  modelVisibleRequestSchema,
  pairedRequest,
  screeningOutputSchema,
  type ModelVisibleRequest,
  type ScreeningAdmission,
} from './screening-request.ts';
import {
  consumeScreeningScript,
  screeningTokenUsageSchema,
  type ScriptStep,
} from './scripted-screening-model.ts';

import type {
  EligibilityClaim,
  LanguageClaim,
  Problem,
  RequirementClaim,
  SafeInt,
  ScreeningBasisV1,
  ScreeningDecisionV1,
  ScreeningOutcome,
  Sha256,
} from '@job-scout/core';
import type { AdmittedScreeningRequestV1 } from './screening-request.ts';
import type {
  ScriptedScreeningModelV1,
  TokenUsage,
} from './scripted-screening-model.ts';

export interface ScreeningTelemetry {
  modelCalls: 0 | 1;
  scriptStarts: 0 | 1;
  capturedRequestHash: Sha256 | null;
  rawOutcome: ScreeningOutcome | null;
  completion: 'none' | 'schema_valid' | 'schema_invalid';
  responseBytes: SafeInt | null;
  rawTechnical: readonly RequirementClaim[] | null;
  rawLanguages: readonly LanguageClaim[] | null;
  rawEligibility: readonly EligibilityClaim[] | null;
  usage: TokenUsage;
  cleanup: 'not_started' | 'closed' | 'failed' | 'timed_out';
}
export type ScreeningExecution<Decision> =
  | {
      kind: 'accepted';
      requestHash: Sha256;
      decision: Decision;
      telemetry: ScreeningTelemetry;
    }
  | { kind: 'unresolved'; problem: Problem; telemetry: ScreeningTelemetry };
export type ScreeningExecutionV1 = ScreeningExecution<ScreeningDecisionV1>;

interface ExecutionBudget {
  signal: AbortSignal;
  now: () => number;
  executionDeadlineMs: number;
  cleanupDeadlineMs: number;
}
export interface ScreeningRunOptions extends ExecutionBudget {
  request: AdmittedScreeningRequestV1;
  basis: ScreeningBasisV1;
  model: ScriptedScreeningModelV1;
}

type Admission = ScreeningAdmission<
  ModelVisibleRequest<string, string>,
  string
>;
type ModelClaims = Pick<
  ModelScreeningResultV1,
  'technical' | 'languages' | 'eligibility'
>;

interface OfflineContract<Decision> {
  open: () => Result<{ admission: Admission; steps: readonly ScriptStep[] }>;
  requestSchema: z.ZodType;
  outputSchema: typeof screeningOutputSchema;
  responseSchema: z.ZodType<ModelClaims>;
  accept: (response: ModelClaims) => Result<Decision>;
}

const responseLimit = 64 * 1024;
const caseAllowance = 2_000;
const cleanupAllowance = 250;

export const screeningTelemetrySchema = z.strictObject({
  modelCalls: z.literal([0, 1]),
  scriptStarts: z.literal([0, 1]),
  capturedRequestHash: screeningHash.nullable(),
  rawOutcome: screeningOutcomeSchema.nullable(),
  completion: z.enum(['none', 'schema_valid', 'schema_invalid']),
  responseBytes: screeningInt.nullable(),
  rawTechnical: z.array(screeningRequirementClaimSchema).max(16).nullable(),
  rawLanguages: z.array(screeningLanguageClaimSchema).max(16).nullable(),
  rawEligibility: z.array(screeningEligibilityClaimSchema).max(16).nullable(),
  usage: screeningTokenUsageSchema,
  cleanup: z.enum(['not_started', 'closed', 'failed', 'timed_out']),
});
export const screeningExecutionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('accepted'),
    requestHash: screeningHash,
    decision: screeningDecisionSchema,
    telemetry: screeningTelemetrySchema,
  }),
  z.strictObject({
    kind: z.literal('unresolved'),
    problem: screeningProblemSchema,
    telemetry: screeningTelemetrySchema,
  }),
]);

function initialTelemetry(): ScreeningTelemetry {
  return {
    modelCalls: 0,
    scriptStarts: 0,
    capturedRequestHash: null,
    rawOutcome: null,
    completion: 'none',
    responseBytes: null,
    rawTechnical: null,
    rawLanguages: null,
    rawEligibility: null,
    usage: { input: null, generation: null, reasoning: null },
    cleanup: 'not_started',
  };
}

function diagnostic(code: ProblemCode): Problem {
  if (code === 'request_contract_failure' || code === 'binding_mismatch') {
    return { code, field: 'request' };
  }
  return { code, field: 'response' };
}

interface Attempt {
  result?: ModelClaims;
  problem?: Problem;
  finalSeen: boolean;
}

function observeText(
  parts: readonly string[],
  telemetry: ScreeningTelemetry,
  state: Attempt,
  responseSchema: OfflineContract<unknown>['responseSchema'],
): void {
  if (state.finalSeen) {
    state.problem = diagnostic('multiple_final_events');
    return;
  }
  state.finalSeen = true;
  telemetry.completion = 'schema_invalid';
  telemetry.responseBytes = parts.reduce(
    (bytes, part) => bytes + Buffer.byteLength(part),
    0,
  );
  if (telemetry.responseBytes > responseLimit) {
    state.problem = diagnostic('response_too_large');
    return;
  }
  if (parts.some((part) => !safeScreeningText(part, true))) {
    state.problem = diagnostic('invalid_json');
    return;
  }
  const text = parts.join('');
  if (text.trim().length === 0) {
    state.problem = diagnostic('empty_response');
    return;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    state.problem = diagnostic('invalid_json');
    return;
  }
  if (
    json &&
    typeof json === 'object' &&
    !Array.isArray(json) &&
    'outcome' in json
  ) {
    const raw = screeningOutcomeSchema.safeParse(
      Object.getOwnPropertyDescriptor(json, 'outcome')?.value,
    );
    if (raw.success) {
      telemetry.rawOutcome = raw.data;
    }
  }
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) {
    state.problem = diagnostic('schema_violation');
    return;
  }
  telemetry.completion = 'schema_valid';
  telemetry.rawTechnical = parsed.data.technical;
  telemetry.rawLanguages = parsed.data.languages;
  telemetry.rawEligibility = parsed.data.eligibility;
  state.result = parsed.data;
}

class OfflineModel extends BaseLlm {
  readonly #admission: Admission;
  readonly #steps: readonly ScriptStep[];
  readonly #contract: OfflineContract<unknown>;
  readonly #telemetry: ScreeningTelemetry;
  readonly #attempt: Attempt;

  constructor(
    admission: Admission,
    steps: readonly ScriptStep[],
    contract: OfflineContract<unknown>,
    telemetry: ScreeningTelemetry,
    attempt: Attempt,
  ) {
    super({ model: admission.envelope.model });
    this.#admission = admission;
    this.#steps = steps;
    this.#contract = contract;
    this.#telemetry = telemetry;
    this.#attempt = attempt;
  }

  override async *generateContentAsync(
    request: LlmRequest,
    stream?: boolean,
    signal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    if (signal?.aborted || this.#telemetry.modelCalls !== 0) {
      return;
    }
    this.#telemetry.modelCalls = 1;
    const capturedHash = capturedRequestHash(
      request,
      stream,
      this.#admission,
      this.#contract.requestSchema,
    );
    if (capturedHash !== this.#admission.requestHash) {
      this.#attempt.problem = diagnostic('request_contract_failure');
      return;
    }
    this.#telemetry.capturedRequestHash = capturedHash;
    this.#telemetry.scriptStarts = 1;
    for (const step of this.#steps) {
      if (step.delayMs > 0) {
        try {
          await wait(step.delayMs, undefined, { signal });
        } catch {
          return;
        }
      }
      if (signal?.aborted) {
        return;
      }
      if (step.kind !== 'text') {
        const codes = {
          refusal: 'refused',
          failure: 'model_failure',
          tool_call: 'unexpected_output',
        } as const;
        this.#attempt.problem ??= diagnostic(codes[step.kind]);
        return;
      }
      if (!this.#attempt.finalSeen && step.usage) {
        this.#telemetry.usage = step.usage;
      }
      if (Buffer.byteLength(step.text) > responseLimit) {
        observeText(
          [step.text],
          this.#telemetry,
          this.#attempt,
          this.#contract.responseSchema,
        );
        return;
      }
      yield {
        content: { role: 'model', parts: [{ text: step.text }] },
        turnComplete: true,
      };
    }
  }

  override connect(): Promise<BaseLlmConnection> {
    return Promise.reject(new Error('Offline model connection prohibited'));
  }
}

function handleEvent(
  event: Event,
  telemetry: ScreeningTelemetry,
  attempt: Attempt,
  agentName: string,
  responseSchema: OfflineContract<unknown>['responseSchema'],
): void {
  if (event.author !== agentName) {
    return;
  }
  if (
    event.errorCode !== undefined ||
    event.errorMessage !== undefined ||
    event.interrupted
  ) {
    attempt.problem ??= diagnostic('model_failure');
    return;
  }
  const parts = event.content?.parts ?? [];
  const actions = event.actions;
  if (
    actions.transferToAgent !== undefined ||
    actions.escalate ||
    actions.skipSummarization ||
    Object.keys(actions.stateDelta).length > 0 ||
    Object.keys(actions.artifactDelta).length > 0 ||
    Object.keys(actions.requestedAuthConfigs).length > 0 ||
    Object.keys(actions.requestedToolConfirmations).length > 0
  ) {
    attempt.problem ??= diagnostic('unexpected_output');
    return;
  }
  if (parts.length === 0) {
    return;
  }
  if (
    event.content?.role !== 'model' ||
    parts.some(
      (part) =>
        typeof part.text !== 'string' ||
        Object.keys(part).some((key) => key !== 'text'),
    )
  ) {
    attempt.problem ??= diagnostic('unexpected_output');
    return;
  }
  if (!event.partial) {
    observeText(
      parts.flatMap(({ text }) => text ?? []),
      telemetry,
      attempt,
      responseSchema,
    );
  }
}

class ScreeningRunner extends InMemoryRunner {
  // The SDK calls close from inside its iterator. This disposable runner
  // performs that close once under the command's separate cleanup deadline.
  override close(): Promise<void> {
    return Promise.resolve();
  }

  closeAfterExecution(): Promise<void> {
    return super.close();
  }
}

async function cleanupRunner(
  runner: ScreeningRunner,
  events: ReturnType<InMemoryRunner['runAsync']> | undefined,
  deadline: number,
): Promise<ScreeningTelemetry['cleanup']> {
  const close = Promise.resolve().then(() => runner.closeAfterExecution());
  const endIteration = Promise.resolve().then(() => events?.return());
  const teardown = Promise.allSettled([close, endIteration]).then((results) => {
    return results.some(({ status }) => status === 'rejected')
      ? ('failed' as const)
      : ('closed' as const);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed_out');
    }, deadline);
  });
  try {
    return await Promise.race([teardown, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function runScreening(
  options: ScreeningRunOptions,
): Promise<ScreeningExecutionV1> {
  const { request, basis, model } = options;
  return runOfflineScreening(options, {
    open() {
      if (pairedRequest(request, basis)) {
        const script = consumeScreeningScript(model);
        if (script) {
          return {
            kind: 'ok',
            value: { admission: request.admission, steps: script.steps },
          };
        }
      }
      return { kind: 'unresolved', problem: diagnostic('binding_mismatch') };
    },
    requestSchema: modelVisibleRequestSchema,
    responseSchema: modelScreeningResultSchema,
    outputSchema: screeningOutputSchema,
    accept: (response) => validateScreeningDecision(basis, response),
  });
}

export async function runOfflineScreening<Decision>(
  options: ExecutionBudget,
  contract: OfflineContract<Decision>,
): Promise<ScreeningExecution<Decision>> {
  const telemetry = initialTelemetry();
  const fail = (code: ProblemCode): ScreeningExecution<Decision> => ({
    kind: 'unresolved',
    problem: diagnostic(code),
    telemetry,
  });
  const { signal, now, executionDeadlineMs, cleanupDeadlineMs } = options;
  const cancelled = () => signal.aborted;
  if (cancelled()) {
    return fail('cancelled');
  }
  const start = now();
  if (
    ![start, executionDeadlineMs, cleanupDeadlineMs].every(Number.isFinite) ||
    cleanupDeadlineMs < executionDeadlineMs ||
    cleanupDeadlineMs > executionDeadlineMs + cleanupAllowance ||
    executionDeadlineMs > start + caseAllowance
  ) {
    return fail('invalid_execution_budget');
  }
  if (start >= executionDeadlineMs) {
    return fail('timeout');
  }
  const opened = contract.open();
  if (opened.kind === 'unresolved') {
    return { ...opened, telemetry };
  }
  const { admission, steps } = opened.value;
  const agentName = admission.envelope.config.labels.adk_agent_name;

  const attempt: Attempt = { finalSeen: false };
  let runner: ScreeningRunner;
  try {
    const agent = new LlmAgent({
      name: agentName,
      model: new OfflineModel(admission, steps, contract, telemetry, attempt),
      instruction: admission.envelope.config.systemInstruction,
      includeContents: 'none',
      outputSchema: contract.outputSchema,
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    runner = new ScreeningRunner({ agent, appName: agentName });
  } catch {
    return fail('runner_initialization_failed');
  }

  let events: ReturnType<InMemoryRunner['runAsync']> | undefined;
  const control = new AbortController();
  const stopped = Promise.withResolvers<ProblemCode>();
  const onAbort = () => {
    stopped.resolve('cancelled');
    control.abort();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => {
      stopped.resolve(signal.aborted ? 'cancelled' : 'timeout');
      control.abort();
    },
    Math.max(0, executionDeadlineMs - now()),
  );

  const executionStopped = () => control.signal.aborted;
  const run = async (): Promise<ProblemCode | undefined> => {
    const userId = 'synthetic-user';
    let session;
    try {
      session = await runner.sessionService.createSession({
        appName: agentName,
        userId,
      });
    } catch {
      return 'runner_initialization_failed';
    }
    if (executionStopped()) {
      return undefined;
    }
    if (now() >= executionDeadlineMs) {
      return 'timeout';
    }
    try {
      const runConfig = { streamingMode: StreamingMode.NONE, maxLlmCalls: 1 };
      // ADK defaults this live-only setting to false unless it is explicitly unset.
      Object.defineProperty(runConfig, 'enableAffectiveDialog', {
        value: undefined,
        enumerable: true,
      });
      events = runner.runAsync({
        sessionId: session.id,
        userId,
        newMessage: {
          role: 'user',
          parts: [{ text: admission.envelope.contents[0].parts[0].text }],
        },
        abortSignal: control.signal,
        runConfig,
      });
      for await (const event of events) {
        if (executionStopped()) {
          break;
        }
        handleEvent(
          event,
          telemetry,
          attempt,
          agentName,
          contract.responseSchema,
        );
      }
    } catch {
      return attempt.problem?.code ?? 'model_failure';
    }
    if (cancelled()) {
      return 'cancelled';
    }
    if (now() >= executionDeadlineMs) {
      return 'timeout';
    }
    return attempt.problem?.code;
  };

  let failure = await Promise.race([stopped.promise, run()]);
  clearTimeout(timer);
  control.abort();
  const candidate = attempt.result;
  if (!failure && !candidate) {
    failure = 'no_response';
  }
  if (!failure && telemetry.scriptStarts !== 1) {
    failure = 'request_contract_failure';
  }
  const cleanupRemaining = Math.min(
    cleanupAllowance,
    cleanupDeadlineMs - now(),
  );
  telemetry.cleanup = await cleanupRunner(
    runner,
    events,
    Math.max(0, cleanupRemaining),
  );
  signal.removeEventListener('abort', onAbort);

  if (failure || !candidate) {
    return fail(failure ?? 'no_response');
  }
  if (cancelled()) {
    return fail('cancelled');
  }
  if (telemetry.cleanup === 'failed') {
    return fail('runner_cleanup_failed');
  }
  if (telemetry.cleanup === 'timed_out') {
    return fail('runner_cleanup_timeout');
  }
  const result = contract.accept(candidate);
  if (result.kind === 'unresolved') {
    return { ...result, telemetry };
  }
  return {
    kind: 'accepted',
    requestHash: admission.requestHash,
    decision: result.value,
    telemetry,
  };
}

export function disableOfflineScreeningSdkLogs(): void {
  setLogger(null);
}
