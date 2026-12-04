import {
  BaseLlm,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
  type BaseLlmConnection,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import {
  canonicalIngestionJson,
  freezeScreeningData,
  isScreeningData,
} from '@job-scout/core';
import { z } from 'zod';
import { capturedRequest, terminalText } from './screening-request.ts';
import {
  screeningAgentV3,
  screeningBindingV3,
  screeningInstructionV3,
  screeningModelV3,
  screeningSchemaV3,
  type ScreeningBindingV3,
} from './screening-request-v3.ts';
import {
  decodeScreeningResponseV3,
  modelTextLimitV3,
} from './screening-response-v3.ts';
import type {
  DecodedScreeningResponseV3,
  OfflineScreeningRunV3,
  ScreeningControlsV3,
} from './screening-contracts-v3.ts';

type Disposition = OfflineScreeningRunV3['disposition'];
type Cleanup = OfflineScreeningRunV3['cleanup'];
type Completion = OfflineScreeningRunV3['completion'];
interface RunObservation {
  disposition: Disposition;
  completion: Completion;
  captureHash: string | null;
  terminal: 'waiting' | 'verified' | 'invalid';
  text?: string;
}
const partSchema = z.strictObject({ text: z.string() });
const replySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('refused') }),
  z.strictObject({ kind: z.literal('no_completion') }),
  z.strictObject({
    kind: z.literal('completion'),
    parts: z.array(z.unknown()),
  }),
]);
const maxTimerMs = 2 ** 31 - 1;

type InvokeModel = (
  request: LlmRequest,
  stream?: boolean,
) => Promise<string | undefined>;

class ScreeningModelV3 extends BaseLlm {
  readonly #invoke: InvokeModel;
  readonly #isOpen: () => boolean;
  #used = false;

  constructor(invoke: InvokeModel, isOpen: () => boolean) {
    super({ model: screeningModelV3 });
    this.#invoke = invoke;
    this.#isOpen = isOpen;
  }

  override async *generateContentAsync(
    request: LlmRequest,
    stream?: boolean,
  ): AsyncGenerator<LlmResponse, void> {
    if (this.#used) {
      throw new Error('Second screening invocation');
    }
    this.#used = true;
    const text = await this.#invoke(request, stream);
    if (text !== undefined && this.#isOpen()) {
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

function observeReply(
  state: RunObservation,
  reply: unknown,
): string | undefined {
  const claimedCompletion =
    typeof reply === 'object' &&
    reply !== null &&
    Object.getOwnPropertyDescriptor(reply, 'kind')?.value === 'completion';
  if (claimedCompletion) {
    state.completion = 'evidenced';
  }
  if (!isScreeningData(reply, 12, true)) {
    state.disposition = 'invalid_completion';
    return undefined;
  }
  const parsed = replySchema.safeParse(reply);
  if (!parsed.success) {
    state.disposition = 'invalid_completion';
    return undefined;
  }
  if (parsed.data.kind !== 'completion') {
    state.disposition = parsed.data.kind;
    return undefined;
  }
  const part = partSchema.safeParse(parsed.data.parts[0]);
  if (
    parsed.data.parts.length !== 1 ||
    !part.success ||
    !part.data.text.trim() ||
    Buffer.byteLength(part.data.text, 'utf8') > modelTextLimitV3
  ) {
    state.disposition = 'invalid_completion';
    return undefined;
  }
  state.text = part.data.text;
  return state.text;
}

function captureIfExpected(
  request: LlmRequest,
  stream: boolean | undefined,
  expected: string,
): string | undefined {
  try {
    const actual = capturedRequest(request, stream);
    if (actual && isScreeningData(actual, 32, true)) {
      const capture = canonicalIngestionJson(actual);
      return capture === expected ? capture : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function trackCutoff(signal: AbortSignal) {
  const stopped = Promise.withResolvers<null>();
  const onAbort = () => {
    stopped.resolve(null);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    promise: stopped.promise,
    dispose: () => {
      signal.removeEventListener('abort', onAbort);
    },
  };
}

async function observeCleanup(
  execution: Promise<Cleanup>,
  milliseconds: number,
): Promise<Cleanup> {
  const timeout = Promise.withResolvers<Cleanup>();
  const timer = setTimeout(
    () => {
      timeout.resolve('unconfirmed');
    },
    Math.max(0, milliseconds),
  );
  try {
    return await Promise.race([execution, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function withholdDecisions(
  decoded: DecodedScreeningResponseV3,
  disposition: Disposition,
): DecodedScreeningResponseV3 {
  const code =
    disposition === 'cleanup_failed'
      ? 'runner_cleanup_failed'
      : 'runner_cleanup_timeout';
  return {
    envelope: decoded.envelope,
    observations: decoded.observations.map((observation) => {
      if (observation.validation?.kind !== 'ok') {
        return observation;
      }
      return {
        ...observation,
        validation: {
          kind: 'unresolved',
          problem: { code, field: 'response' },
          structuralValid: observation.structuralValid,
          factualEvidence: observation.factualEvidence,
          ...(observation.validation.rawTechnical
            ? { rawTechnical: observation.validation.rawTechnical }
            : {}),
        },
      };
    }),
  };
}

async function executeAdk(
  binding: ScreeningBindingV3,
  model: ScreeningModelV3,
  signal: AbortSignal,
  isOpen: () => boolean,
  onTerminal: (text: string | undefined) => void,
): Promise<Cleanup> {
  try {
    const agent = new LlmAgent({
      name: screeningAgentV3,
      model,
      instruction: screeningInstructionV3,
      outputSchema: structuredClone(screeningSchemaV3),
      includeContents: 'none',
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
    });
    const runner = new InMemoryRunner({ agent, appName: screeningAgentV3 });
    const userId = 'synthetic-user';
    const session = await runner.sessionService.createSession({
      appName: screeningAgentV3,
      userId,
    });
    if (!isOpen()) {
      return 'not_started';
    }
    const runConfig = { streamingMode: StreamingMode.NONE, maxLlmCalls: 1 };
    // Omit ADK's live-only default from the non-streaming capture.
    Object.defineProperty(runConfig, 'enableAffectiveDialog', {
      value: undefined,
      enumerable: true,
    });
    const events = runner.runAsync({
      sessionId: session.id,
      userId,
      newMessage: { role: 'user', parts: [{ text: binding.userText }] },
      abortSignal: signal,
      runConfig,
    });
    for (
      let step = await events.next();
      !step.done;
      step = await events.next()
    ) {
      if (!isOpen()) {
        onTerminal(undefined);
        const returned = await events.return(undefined);
        return returned.done ? 'closed' : 'failed';
      }
      onTerminal(terminalText(step.value, screeningAgentV3));
    }
    return 'closed';
  } catch {
    return 'failed';
  }
}

export async function runScreeningV3Offline(
  controls: ScreeningControlsV3,
): Promise<OfflineScreeningRunV3> {
  const { request, invoke, signal, deadlineMs, cleanupDeadlineMs, now } =
    controls;
  const requestHash = request.requestHash;
  const notStarted = (disposition: Disposition): OfflineScreeningRunV3 => ({
    disposition,
    completion: 'unproven',
    cleanup: 'not_started',
    requestHash,
    captureHash: null,
    decoded: null,
  });
  const start = now();
  const cancelled = () => signal.aborted;
  if (cancelled()) {
    return notStarted('cancelled');
  }
  if (
    ![start, deadlineMs, cleanupDeadlineMs].every(Number.isFinite) ||
    deadlineMs <= start ||
    cleanupDeadlineMs < deadlineMs ||
    cleanupDeadlineMs - start > maxTimerMs
  ) {
    return notStarted('timeout');
  }
  const binding = screeningBindingV3(request);
  if (!binding) {
    return notStarted('capture_mismatch');
  }

  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const cutoff = trackCutoff(combined);
  const isOpen = () => {
    const current = now();
    return !combined.aborted && current >= start && current < deadlineMs;
  };
  const timer = setTimeout(
    () => {
      controller.abort();
    },
    Math.max(0, deadlineMs - now()),
  );
  const state: RunObservation = {
    disposition: 'no_completion',
    completion: 'unproven',
    captureHash: null,
    terminal: 'waiting',
  };
  const model = new ScreeningModelV3(async (llmRequest, stream) => {
    if (!isOpen()) {
      return undefined;
    }
    const canonicalCapture = captureIfExpected(
      llmRequest,
      stream,
      binding.canonicalCapture,
    );
    if (!canonicalCapture) {
      state.disposition = 'capture_mismatch';
      return undefined;
    }
    if (!isOpen()) {
      return undefined;
    }
    state.captureHash = request.captureHash;
    try {
      const responder = invoke({
        canonicalCapture,
        strictBody: binding.strictBody,
        signal: combined,
      });
      const reply = await Promise.race([responder, cutoff.promise]);
      if (isOpen()) {
        return observeReply(state, reply);
      }
    } catch {
      if (isOpen()) {
        state.disposition = 'responder_failed';
      }
    }
    return undefined;
  }, isOpen);

  const execution = executeAdk(binding, model, combined, isOpen, (text) => {
    if (
      state.terminal !== 'waiting' ||
      text === undefined ||
      state.text !== text
    ) {
      state.terminal = 'invalid';
      return;
    }
    state.terminal = 'verified';
  }).then((result) => {
    const finishedAt = now();
    if (finishedAt >= start && finishedAt <= cleanupDeadlineMs) {
      return result;
    }
    return 'unconfirmed' as const;
  });
  await Promise.race([execution, cutoff.promise]);
  const expiredBeforeTerminal = !isOpen() && state.terminal !== 'verified';
  clearTimeout(timer);
  if (expiredBeforeTerminal || cancelled()) {
    controller.abort();
  }
  const cleanup = await observeCleanup(execution, cleanupDeadlineMs - now());
  cutoff.dispose();
  controller.abort();

  let disposition = state.disposition;
  let decoded: DecodedScreeningResponseV3 | null = null;
  if (cancelled()) {
    disposition = 'cancelled';
  } else if (expiredBeforeTerminal) {
    disposition = 'timeout';
  } else if (cleanup === 'failed' || cleanup === 'unconfirmed') {
    disposition =
      cleanup === 'failed' ? 'cleanup_failed' : 'cleanup_unconfirmed';
    if (state.terminal === 'verified' && state.text !== undefined) {
      decoded = withholdDecisions(
        decodeScreeningResponseV3(request, state.text),
        disposition,
      );
    }
  } else if (state.terminal === 'verified' && state.text !== undefined) {
    disposition = 'completed';
    decoded = decodeScreeningResponseV3(request, state.text);
  } else if (state.text !== undefined || state.terminal === 'invalid') {
    disposition = 'invalid_completion';
  }
  return freezeScreeningData({
    disposition,
    completion: state.completion,
    cleanup,
    requestHash,
    captureHash: state.captureHash,
    decoded,
  });
}
