import {
  BaseLlm,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
  isFinalResponse,
  type BaseLlmConnection,
  type Event,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import {
  canonicalIngestionJson,
  isScreeningData,
  validateScreeningDecisionV2,
} from '@job-scout/core';
import { capturedRequest } from '../screening-request.ts';
import {
  groqModel,
  resolveGroqAddress,
  startGroqHttps,
  type GroqHttpResponse,
} from './groq-https.ts';
import {
  readGroqCandidate,
  readGroqResponse,
  type GroqResponse,
} from './groq-response.ts';
import type {
  GroqScreeningControls,
  GroqScreeningResult,
  PreparedGroqScreeningAttempt,
} from './groq-contracts.ts';
import type { screeningBindingV2 } from '../screening-v2.ts';

interface Capture {
  readonly body: Buffer;
  readonly canonicalCapture: string;
}
interface State {
  reason: string;
  observedStart: boolean;
  response?: GroqResponse;
  delivery: 'unsent' | 'possible' | 'responded';
}

interface Iteration {
  events?: ReturnType<InMemoryRunner['runAsync']>;
  candidate?: string;
  outcome: 'running' | 'closed' | 'failed';
  valid: boolean;
}

function controlCutoff(signal: AbortSignal) {
  const stopped = Promise.withResolvers<null>();
  const stop = () => {
    stopped.resolve(null);
  };
  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener('abort', stop, { once: true });
  }
  return {
    promise: stopped.promise,
    dispose: () => {
      signal.removeEventListener('abort', stop);
    },
  };
}

type Invoke = (
  request: LlmRequest,
  stream?: boolean,
) => Promise<string | undefined>;

class GroqModel extends BaseLlm {
  readonly #invoke: Invoke;
  #used = false;

  constructor(invoke: Invoke) {
    super({ model: groqModel });
    this.#invoke = invoke;
  }

  override async *generateContentAsync(
    request: LlmRequest,
    stream?: boolean,
  ): AsyncGenerator<LlmResponse, void> {
    if (this.#used) {
      throw new Error('Second screening model invocation');
    }
    this.#used = true;
    const text = await this.#invoke(request, stream);
    if (text !== undefined) {
      yield {
        content: { role: 'model', parts: [{ text }] },
        turnComplete: true,
      };
    }
  }

  override connect(): Promise<BaseLlmConnection> {
    return Promise.reject(new Error('Screening uses non-streaming inference'));
  }
}

function terminalText(event: Event, agentName: string): string | undefined {
  const { actions, content } = event;
  const allowedActions = [
    'skipSummarization',
    'stateDelta',
    'artifactDelta',
    'transferToAgent',
    'escalate',
    'requestedAuthConfigs',
    'requestedToolConfirmations',
  ];
  if (
    event.author !== agentName ||
    event.partial ||
    event.interrupted ||
    event.errorCode !== undefined ||
    event.errorMessage !== undefined ||
    event.longRunningToolIds?.length ||
    actions.transferToAgent !== undefined ||
    actions.escalate ||
    actions.skipSummarization ||
    Object.keys(actions.stateDelta).length ||
    Object.keys(actions.artifactDelta).length ||
    Object.keys(actions.requestedAuthConfigs).length ||
    Object.keys(actions.requestedToolConfirmations).length ||
    Object.keys(actions).some((key) => !allowedActions.includes(key)) ||
    content?.role !== 'model' ||
    Object.keys(content).some((key) => key !== 'role' && key !== 'parts') ||
    content.parts?.length !== 1
  ) {
    return;
  }
  const [part] = content.parts;
  if (
    typeof part?.text === 'string' &&
    Object.keys(part).length === 1 &&
    Buffer.byteLength(part.text) <= 64 * 1024 &&
    isFinalResponse(event)
  ) {
    return part.text;
  }
  return undefined;
}

async function observeCleanup(
  iteration: Iteration,
  execution: Promise<void>,
  milliseconds: number,
): Promise<GroqScreeningResult['cleanup']> {
  if (iteration.outcome === 'running') {
    const returned = iteration.events?.return(undefined).catch(() => {
      iteration.outcome = 'failed';
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<false>((resolve) => {
      timer = setTimeout(
        () => {
          resolve(false);
        },
        Math.max(0, milliseconds),
      );
    });
    const settled = await Promise.race([
      Promise.all([execution, returned]).then(() => true as const),
      cutoff,
    ]);
    clearTimeout(timer);
    if (!settled) {
      return 'uncertain';
    }
  }
  if (!iteration.events) {
    return 'not_started';
  }
  return iteration.outcome === 'closed' ? 'closed' : 'uncertain';
}

export async function runGroqAdk(
  prepared: PreparedGroqScreeningAttempt,
  capture: Capture,
  binding: ReturnType<typeof screeningBindingV2>,
  controls: GroqScreeningControls,
): Promise<GroqScreeningResult> {
  const { now, offlineTransport } = controls;
  const cancelled = () => controls.signal.aborted;
  const startedAt = now();
  const deadline = Math.min(controls.executionDeadlineMs, startedAt + 30_000);
  const cleanupDeadline = Math.min(
    controls.cleanupDeadlineMs,
    deadline + 1_000,
  );
  const state: State = {
    reason: 'invalid_execution_budget',
    observedStart: false,
    delivery: 'unsent',
  };
  const evidence = (
    cleanup: GroqScreeningResult['cleanup'],
    rawOutcome: GroqScreeningResult['rawOutcome'],
  ) => ({
    delivery: state.delivery,
    cleanup,
    usage: state.response?.usage ?? null,
    ...(state.response?.partialUsage
      ? { partialUsage: state.response.partialUsage }
      : {}),
    rawOutcome,
    observedStart: state.observedStart,
    ...(state.response?.digest ? { receiptDigest: state.response.digest } : {}),
    ...(state.response?.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: state.response.retryAfterMs }),
  });
  if (
    ![startedAt, deadline, cleanupDeadline].every(Number.isFinite) ||
    deadline <= startedAt ||
    cleanupDeadline < deadline ||
    cancelled() ||
    !/^[\x21-\x7e]{1,2048}$/.test(controls.credential)
  ) {
    return {
      kind: 'unresolved',
      reason: state.reason,
      ...evidence('not_started', null),
    };
  }

  const local = new AbortController();
  const signal = AbortSignal.any([controls.signal, local.signal]);
  const cutoff = controlCutoff(signal);
  const timer = setTimeout(() => {
    local.abort();
  }, deadline - startedAt);
  const isOpen = () =>
    !signal.aborted && now() >= startedAt && now() < deadline;
  const model = new GroqModel(async (request, stream) => {
    state.reason = 'binding_mismatch';
    const actual = capturedRequest(request, stream);
    if (
      !isOpen() ||
      !actual ||
      !isScreeningData(actual, 32, true) ||
      canonicalIngestionJson(actual) !== capture.canonicalCapture
    ) {
      return;
    }
    state.reason = 'resolution_failed';
    const address = await Promise.race([
      cutoff.promise,
      resolveGroqAddress(signal, offlineTransport),
    ]);
    if (!address || !isOpen()) {
      return;
    }
    let response: Promise<GroqHttpResponse | null> | undefined;
    let allowed = true;
    state.reason = 'authorization_refused';
    try {
      await Promise.race([
        cutoff.promise,
        controls.authorizeAndStart((permit) => {
          if (
            !allowed ||
            !permit.isCurrent() ||
            !isOpen() ||
            permit.signal.aborted ||
            !Number.isFinite(permit.expiresAtMs) ||
            now() >= permit.expiresAtMs
          ) {
            return false;
          }
          allowed = false;
          state.delivery = 'possible';
          response = startGroqHttps(
            prepared,
            capture.body,
            address,
            controls.credential,
            AbortSignal.any([signal, permit.signal]),
            offlineTransport,
          );
          state.observedStart = true;
          return true;
        }),
      ]);
    } finally {
      allowed = false;
    }
    if (!response) {
      return;
    }
    state.reason = 'connection_lost';
    const received = await response;
    if (received) {
      if (received.status !== 0) {
        state.delivery = 'responded';
      }
      state.response = readGroqResponse(received);
    }
    return state.response?.kind === 'text' && isOpen()
      ? state.response.text
      : undefined;
  });

  const iteration: Iteration = { outcome: 'running', valid: true };
  const appName = binding.agentName;
  const execute = async () => {
    const agent = new LlmAgent({
      name: appName,
      model,
      instruction: binding.instruction,
      outputSchema: binding.outputSchema,
      includeContents: 'none',
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    const runner = new InMemoryRunner({ agent, appName });
    const userId = 'synthetic-user';
    const session = await runner.sessionService.createSession({
      appName,
      userId,
    });
    if (!isOpen()) {
      iteration.outcome = 'closed';
      return;
    }
    const runConfig = { streamingMode: StreamingMode.NONE, maxLlmCalls: 1 };
    // ADK 2.5.0 otherwise injects a live-only option into the captured request.
    Object.defineProperty(runConfig, 'enableAffectiveDialog', {
      value: undefined,
      enumerable: true,
    });
    iteration.events = runner.runAsync({
      sessionId: session.id,
      userId,
      newMessage: {
        role: 'user',
        parts: structuredClone(
          prepared.expectedCapture.contents[0]?.parts ?? [],
        ),
      },
      abortSignal: signal,
      runConfig,
    });
    for await (const event of iteration.events) {
      const text = terminalText(event, appName);
      if (
        text === undefined ||
        iteration.candidate !== undefined ||
        text !==
          (state.response?.kind === 'text' ? state.response.text : undefined)
      ) {
        iteration.valid = false;
        break;
      }
      iteration.candidate = text;
    }
    iteration.outcome = 'closed';
  };

  const execution = execute().catch(() => {
    iteration.valid = false;
    iteration.outcome = 'failed';
  });
  await Promise.race([cutoff.promise, execution]);
  clearTimeout(timer);
  const stopped = !isOpen();
  local.abort();
  cutoff.dispose();
  const cleanup = await observeCleanup(
    iteration,
    execution,
    cleanupDeadline - now(),
  );
  const reply = state.response;
  const candidate =
    reply?.kind === 'text' ? readGroqCandidate(reply.text) : null;
  const parsed =
    iteration.valid && iteration.candidate !== undefined && candidate
      ? validateScreeningDecisionV2(controls.basis, candidate.value)
      : null;
  const receipt = {
    ...evidence(cleanup, candidate?.outcome ?? null),
    validatedResponse: parsed?.kind === 'ok',
  };
  if (cleanup === 'uncertain' || stopped || cancelled()) {
    let reason = 'attempt_timeout';
    if (cancelled()) {
      reason = 'cancelled';
    } else if (cleanup === 'uncertain') {
      reason = 'cleanup_uncertain';
    }
    return { ...receipt, kind: 'unresolved', reason };
  }
  if (iteration.valid && reply?.kind === 'refused') {
    return { ...receipt, kind: 'refused' };
  }
  if (parsed?.kind === 'ok') {
    return { ...receipt, kind: 'accepted', decision: parsed.value };
  }
  let reason = state.reason;
  if (reply?.kind === 'unresolved') {
    reason = reply.reason;
  } else if (reply) {
    reason = 'invalid_completion';
  }
  return { ...receipt, kind: 'unresolved', reason };
}
