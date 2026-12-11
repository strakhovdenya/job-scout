import {
  freezeScreeningData,
  hashIngestionJson,
  type Result,
  type ScreeningCharge,
  type ScreeningContextV3,
  type ScreeningMeterEvidenceV3,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type {
  GroqRequestDescriptor,
  GroqScreeningControls,
  GroqScreeningProfile,
} from './screening-transport/groq-contracts.ts';
import {
  dispatchGroq,
  type GroqDispatchState,
} from './screening-transport/groq-dispatch.ts';
import {
  groqAuthority,
  groqHeaders,
  groqModel,
  groqPath,
} from './screening-transport/groq-https.ts';
import {
  readGroqResponse,
  type GroqResponse,
} from './screening-transport/groq-response.ts';
import {
  buildScreeningRequestV3,
  screeningBindingV3,
} from './screening-request-v3.ts';
import { decodeScreeningResponseV3 } from './screening-response-v3.ts';
import {
  runScreeningV3Offline,
  withholdDecisions,
} from './screening-run-v3.ts';
import type {
  OfflineScreeningRunV3,
  ScreeningObservationV3,
  ScreeningRequestV3,
} from './screening-contracts-v3.ts';

declare const preparedGroqV3Brand: unique symbol;

export interface PreparedGroqScreeningAttemptV3 {
  readonly [preparedGroqV3Brand]: true;
  readonly request: GroqRequestDescriptor;
  readonly capture: ScreeningRequestV3;
  readonly charge: ScreeningCharge;
}

export type GroqScreeningControlsV3 = Omit<GroqScreeningControls, 'basis'>;

export interface GroqScreeningResultV3 {
  readonly receipt: ScreeningPhysicalReceiptV3;
  readonly observations: readonly ScreeningObservationV3[];
}

const preparations = new WeakSet<PreparedGroqScreeningAttemptV3>();
const absent: ScreeningMeterEvidenceV3 = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
};

export function prepareGroqScreeningAttemptV3(
  context: ScreeningContextV3,
  profile: GroqScreeningProfile,
): Result<PreparedGroqScreeningAttemptV3> {
  const built = buildScreeningRequestV3(context, profile);
  if (built.kind !== 'ok') {
    return built;
  }
  const { maxInputTokens: inputTokens, maxCompletionTokens: completionTokens } =
    profile;
  const combinedTokens = inputTokens + completionTokens;
  if (!Number.isSafeInteger(combinedTokens)) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_too_large', field: 'request' },
    };
  }
  const capture = built.value;
  const origin = 'https://' + groqAuthority;
  const prepared = freezeScreeningData({
    request: {
      method: 'POST',
      origin,
      path: groqPath,
      model: groqModel,
      bodySha256: capture.bodyHash,
      bodyBytes: capture.bodyBytes,
      identitySha256: hashIngestionJson([
        'groq-screening-wire-v3',
        'POST',
        origin,
        groqPath,
        groqModel,
        groqHeaders(capture.bodyBytes),
        capture.requestHash,
        capture.captureHash,
        capture.bodyHash,
      ]),
    },
    capture,
    charge: { requests: 1, inputTokens, completionTokens, combinedTokens },
  }) as PreparedGroqScreeningAttemptV3;
  preparations.add(prepared);
  return { kind: 'ok', value: prepared };
}

interface Dispatch extends GroqDispatchState {
  reply?: GroqResponse;
  status?: number;
  latencyMs?: number;
}

function dispositionOf(
  state: Dispatch,
  run: OfflineScreeningRunV3,
): ScreeningPhysicalReceiptV3['disposition'] {
  if (state.delivery === 'unsent') {
    return 'unsent';
  }
  if (state.reply?.generationError) {
    return 'generation_failed';
  }
  if (state.reply?.kind === 'refused') {
    return 'refused';
  }
  if (state.reply?.completionEvidenced) {
    if (
      run.disposition === 'cleanup_failed' ||
      run.disposition === 'cleanup_unconfirmed' ||
      run.disposition === 'timeout' ||
      run.disposition === 'cancelled'
    ) {
      return 'cleanup_failed';
    }
    return 'completed';
  }
  if (state.reply?.kind === 'unresolved') {
    return state.reply.reason === 'temporary_status'
      ? 'transport_failure'
      : 'unproven_completion';
  }
  if (run.disposition === 'timeout') {
    return 'timeout';
  }
  return state.delivery === 'possible'
    ? 'transport_failure'
    : 'unproven_completion';
}

export async function runGroqScreeningAttemptV3(
  prepared: PreparedGroqScreeningAttemptV3,
  controls: GroqScreeningControlsV3,
): Promise<GroqScreeningResultV3> {
  const { signal, now, credential, executionDeadlineMs, cleanupDeadlineMs } =
    controls;
  if (
    !preparations.delete(prepared) ||
    !/^[\x21-\x7e]{1,2048}$/.test(credential)
  ) {
    return {
      receipt: {
        schemaVersion: 3,
        delivery: 'unsent',
        observedStart: false,
        completion: 'unproven',
        envelope: null,
        disposition: 'unsent',
        metering: absent,
      },
      observations: [],
    };
  }
  const startedAt = now();
  const deadlineMs = Math.min(executionDeadlineMs, startedAt + 30_000);
  const binding = screeningBindingV3(prepared.capture);
  const state: Dispatch = {
    reason: 'binding_mismatch',
    delivery: 'unsent',
    observedStart: false,
  };
  const run = await runScreeningV3Offline({
    request: prepared.capture,
    signal,
    now,
    deadlineMs,
    cleanupDeadlineMs: Math.min(cleanupDeadlineMs, deadlineMs + 1_000),
    async invoke(actual) {
      if (
        actual.canonicalCapture !== binding?.canonicalCapture ||
        actual.strictBody !== binding.strictBody
      ) {
        return { kind: 'no_completion' };
      }
      const received = await dispatchGroq(
        prepared.request,
        Buffer.from(actual.strictBody, 'utf8'),
        controls,
        state,
        actual.signal,
        () => {
          const at = now();
          return !actual.signal.aborted && at >= startedAt && at < deadlineMs;
        },
        true,
      );
      if (!received) {
        return { kind: 'no_completion' };
      }
      if (received.status > 0) {
        state.status = received.status;
      }
      const response = readGroqResponse(received);
      state.reply = response;
      if (state.startedAtMs !== undefined) {
        const elapsed = Math.floor(now() - state.startedAtMs);
        if (
          Number.isSafeInteger(elapsed) &&
          elapsed >= 0 &&
          elapsed <= 31_000
        ) {
          state.latencyMs = elapsed;
        }
      }
      if (response.kind === 'text') {
        return { kind: 'completion', parts: [{ text: response.text }] };
      }
      if (response.kind === 'refused') {
        return { kind: 'refused' };
      }
      return { kind: 'no_completion' };
    },
  });
  const reply = state.reply;
  let decoded = run.decoded;
  if (!decoded && reply?.kind === 'text') {
    decoded = withholdDecisions(
      decodeScreeningResponseV3(prepared.capture, reply.text),
      run.disposition,
    );
  }
  return {
    receipt: {
      schemaVersion: 3,
      delivery: state.delivery,
      observedStart: state.observedStart,
      completion: reply?.completionEvidenced ? 'evidenced' : 'unproven',
      envelope: decoded?.envelope ?? null,
      disposition: dispositionOf(state, run),
      metering: reply?.metering ?? absent,
      ...(reply?.digest ? { receiptDigest: reply.digest } : {}),
      ...(state.status === undefined ? {} : { status: state.status }),
      ...(reply?.generationError ? { code: reply.generationError } : {}),
      ...(reply?.finishReason ? { finishReason: reply.finishReason } : {}),
      terminal: run.disposition === 'completed' ? 'verified' : 'unproven',
      ...(state.latencyMs === undefined ? {} : { latencyMs: state.latencyMs }),
      ...(reply?.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: reply.retryAfterMs }),
    },
    observations: decoded?.observations ?? [],
  };
}
