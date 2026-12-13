import { X509Certificate } from 'node:crypto';
import {
  canonicalIngestionJson,
  freezeScreeningData,
  isScreeningData,
  recognizesRankingInput,
  type RankingInputV1,
  type RankingObservationV1,
  type Result,
  type ScreeningCharge,
  type ScreeningMeterEvidenceV3,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import { capturedRequest, controlCutoff } from './screening-request.ts';
import {
  executeScreeningAdk,
  observeScreeningCleanup,
  SingleInvocationScreeningModel,
} from './screening-run-v3.ts';
import {
  dispatchGroq,
  type GroqDispatchState,
} from './screening-transport/groq-dispatch.ts';
import {
  readGroqResponse,
  type GroqResponse,
} from './screening-transport/groq-response.ts';
import { rankingInstructionV1 } from './ranking-instruction.ts';
import { decodeRankingResponseV1 } from './ranking-response.ts';
import {
  materializeRankingWireV1,
  rankingAdkSchemaV1,
  rankingAgentNameV1,
  rankingGenerationLimitV1,
  rankingModelV1,
} from './ranking-wire.ts';
import type {
  GroqRequestDescriptor,
  GroqScreeningControls,
  GroqScreeningProfile,
} from './screening-transport/groq-contracts.ts';

export { decodeRankingResponseV1 } from './ranking-response.ts';
export {
  reconstructRankingRequestV1,
  rankingModelV1,
  rankingGenerationLimitV1,
} from './ranking-wire.ts';

declare const preparedRanking: unique symbol;

export interface PreparedGroqRankingAttemptV1 {
  readonly [preparedRanking]: true;
  readonly request: GroqRequestDescriptor;
  readonly captureSha256: string;
  readonly captureBytes: number;
  readonly charge: ScreeningCharge;
}

export interface GroqRankingControlsV1 extends Omit<
  GroqScreeningControls,
  'basis'
> {
  readonly observeCapture?: (capture: unknown) => void;
}

export interface GroqRankingAttemptV1 {
  readonly receipt: Omit<ScreeningPhysicalReceiptV3, 'schemaVersion'>;
  readonly observation: RankingObservationV1 | null;
}

const preparations = new WeakMap<
  PreparedGroqRankingAttemptV1,
  {
    userText: string;
    wire: ReturnType<typeof materializeRankingWireV1>;
  }
>();
const absent: ScreeningMeterEvidenceV3 = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
};

function usableCertificate(ca: string | undefined): boolean {
  if (!ca || ca.length > 32_768) {
    return false;
  }
  try {
    new X509Certificate(ca);
    return true;
  } catch {
    return false;
  }
}

export function prepareGroqRankingAttemptV1(
  input: RankingInputV1,
  profile: GroqScreeningProfile,
): Result<PreparedGroqRankingAttemptV1> {
  if (
    !recognizesRankingInput(input) ||
    profile.model !== rankingModelV1 ||
    profile.maxCompletionTokens !== rankingGenerationLimitV1 ||
    !Number.isSafeInteger(profile.maxInputTokens) ||
    profile.maxInputTokens <= 0
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_contract_failure', field: 'request' },
    };
  }
  const wire = materializeRankingWireV1(input.rankingInputText);
  const inputTokens = profile.maxInputTokens;
  const combinedTokens = inputTokens + rankingGenerationLimitV1;
  // The full POST includes the message text, schema and framing. Reserve the
  // entire configured input upper bound for this controlled synthetic route.
  if (
    wire.captureBytes > 48 * 1024 ||
    wire.request.bodyBytes > 64 * 1024 ||
    wire.request.bodyBytes > inputTokens ||
    !Number.isSafeInteger(combinedTokens)
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_too_large', field: 'request' },
    };
  }
  const value = freezeScreeningData({
    request: wire.request,
    captureSha256: wire.captureSha256,
    captureBytes: wire.captureBytes,
    charge: {
      requests: 1,
      inputTokens,
      completionTokens: rankingGenerationLimitV1,
      combinedTokens,
    },
  }) as PreparedGroqRankingAttemptV1;
  preparations.set(value, { userText: input.rankingInputText, wire });
  return { kind: 'ok', value };
}

interface RankingDispatch extends GroqDispatchState {
  reply?: GroqResponse;
  status?: number;
}

function physicalDisposition(
  state: RankingDispatch,
  timedOut: boolean,
  verified: boolean,
  structurallyInvalid: boolean,
): GroqRankingAttemptV1['receipt']['disposition'] {
  const reply = state.reply;
  if (state.delivery === 'unsent') {
    return 'unsent';
  }
  if (reply?.generationError) {
    return 'generation_failed';
  }
  if (reply?.kind === 'refused') {
    return 'refused';
  }
  if (reply?.completionEvidenced) {
    return verified || structurallyInvalid ? 'completed' : 'cleanup_failed';
  }
  if (timedOut) {
    return 'timeout';
  }
  if (reply?.kind === 'unresolved') {
    return reply.reason === 'temporary_status'
      ? 'transport_failure'
      : 'unproven_completion';
  }
  return state.delivery === 'possible'
    ? 'transport_failure'
    : 'unproven_completion';
}

export async function runGroqRankingAttemptV1(
  request: PreparedGroqRankingAttemptV1,
  controls: GroqRankingControlsV1,
): Promise<GroqRankingAttemptV1> {
  const prepared = preparations.get(request);
  preparations.delete(request);
  const { now, offlineTransport, signal: outerSignal } = controls;
  const cancelled = () => outerSignal.aborted;
  const startedAt = now();
  const deadline = Math.min(startedAt + 30_000, controls.executionDeadlineMs);
  const cleanupDeadline = Math.min(
    deadline + 1_000,
    controls.cleanupDeadlineMs,
  );
  if (
    !prepared ||
    !offlineTransport ||
    !usableCertificate(offlineTransport.ca) ||
    !/^[\x21-\x7e]{1,2048}$/.test(controls.credential) ||
    cancelled() ||
    ![startedAt, deadline, cleanupDeadline].every(Number.isFinite) ||
    deadline <= startedAt ||
    cleanupDeadline < deadline
  ) {
    return {
      receipt: {
        delivery: 'unsent',
        observedStart: false,
        completion: 'unproven',
        envelope: null,
        disposition: 'unsent',
        metering: absent,
      },
      observation: null,
    };
  }
  const local = new AbortController();
  const signal = AbortSignal.any([outerSignal, local.signal]);
  const cutoff = controlCutoff(signal);
  const timer = setTimeout(() => {
    local.abort();
  }, deadline - startedAt);
  const isOpen = () =>
    !signal.aborted && now() >= startedAt && now() < deadline;
  const state: RankingDispatch = {
    delivery: 'unsent',
    observedStart: false,
    reason: 'binding_mismatch',
  };
  const confirmation = { events: 0, matched: false };
  const model = new SingleInvocationScreeningModel(
    rankingModelV1,
    async (llmRequest, stream) => {
      const actual = capturedRequest(llmRequest, stream);
      if (
        !isOpen() ||
        !actual ||
        !isScreeningData(actual, 32, true) ||
        canonicalIngestionJson(actual) !== prepared.wire.capture
      ) {
        return undefined;
      }
      controls.observeCapture?.(freezeScreeningData(structuredClone(actual)));
      const received = await dispatchGroq(
        request.request,
        Buffer.from(prepared.wire.body),
        controls,
        state,
        signal,
        isOpen,
        true,
      );
      if (!received) {
        return undefined;
      }
      if (received.status > 0) {
        state.status = received.status;
      }
      state.reply = readGroqResponse(received, rankingModelV1);
      return state.reply.kind === 'text' ? state.reply.text : undefined;
    },
    isOpen,
  );
  const execution = executeScreeningAdk(
    {
      agentName: rankingAgentNameV1,
      instruction: rankingInstructionV1,
      outputSchema: rankingAdkSchemaV1,
      userText: prepared.userText,
    },
    model,
    signal,
    isOpen,
    (text) => {
      confirmation.events += 1;
      confirmation.matched =
        text !== undefined &&
        state.reply?.kind === 'text' &&
        text === state.reply.text;
    },
  );
  await Promise.race([execution, cutoff.promise]);
  const timedOut = !isOpen() && confirmation.events === 0;
  clearTimeout(timer);
  const cleanup = await observeScreeningCleanup(
    execution,
    cleanupDeadline - now(),
  );
  cutoff.dispose();
  local.abort();
  const terminal =
    cleanup === 'closed' &&
    confirmation.events === 1 &&
    confirmation.matched &&
    now() <= cleanupDeadline &&
    !cancelled() &&
    !timedOut;
  const reply = state.reply;
  let observation =
    reply?.kind === 'text'
      ? decodeRankingResponseV1(Buffer.from(reply.text))
      : null;
  const structurallyInvalid =
    observation?.disposition === 'invalid_response' ||
    (reply?.kind === 'unresolved' && reply.completionEvidenced === true);
  if (!terminal && observation?.result) {
    observation = {
      ...observation,
      reason: observation.result.reason,
      result: null,
    };
  }
  let envelope: GroqRankingAttemptV1['receipt']['envelope'] = null;
  if (observation) {
    envelope = observation.attributable ? 'attributable' : 'unsafe';
  }
  return freezeScreeningData({
    receipt: {
      delivery: state.delivery,
      observedStart: state.observedStart,
      completion: reply?.completionEvidenced ? 'evidenced' : 'unproven',
      envelope,
      disposition: physicalDisposition(
        state,
        timedOut,
        terminal,
        structurallyInvalid,
      ),
      metering: reply?.metering ?? absent,
      ...(reply?.digest ? { receiptDigest: reply.digest } : {}),
      ...(state.status === undefined ? {} : { status: state.status }),
      ...(reply?.generationError ? { code: reply.generationError } : {}),
      ...(reply?.finishReason ? { finishReason: reply.finishReason } : {}),
      ...(reply?.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: reply.retryAfterMs }),
      terminal: terminal ? 'verified' : 'unproven',
    },
    observation,
  });
}
