import { controlCutoff } from '../screening-request.ts';
import {
  resolveGroqAddress,
  startGroqHttps,
  type GroqHttpResponse,
} from './groq-https.ts';
import type {
  GroqRequestDescriptor,
  GroqScreeningControls,
} from './groq-contracts.ts';

export interface GroqDispatchState {
  reason: string;
  observedStart: boolean;
  startedAtMs?: number;
  delivery: 'unsent' | 'possible' | 'responded';
}

export async function dispatchGroq(
  request: GroqRequestDescriptor,
  body: Buffer,
  controls: Omit<GroqScreeningControls, 'basis'>,
  state: GroqDispatchState,
  signal: AbortSignal,
  isOpen: () => boolean,
  inspectGenerationErrors: boolean,
): Promise<GroqHttpResponse | null> {
  const { now, offlineTransport, credential } = controls;
  const cutoff = controlCutoff(signal);
  let allowed = true;
  try {
    state.reason = 'resolution_failed';
    const address = await Promise.race([
      cutoff.promise,
      resolveGroqAddress(signal, offlineTransport),
    ]);
    if (!address || !isOpen()) {
      return null;
    }
    let response: Promise<GroqHttpResponse | null> | undefined;
    state.reason = 'authorization_refused';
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
          request,
          body,
          address,
          credential,
          AbortSignal.any([signal, permit.signal]),
          offlineTransport,
          inspectGenerationErrors,
        );
        state.observedStart = true;
        state.startedAtMs = now();
        return true;
      }),
    ]);
    allowed = false;
    if (!response) {
      return null;
    }
    state.reason = 'connection_lost';
    const received = await response;
    if (received && received.status !== 0) {
      state.delivery = 'responded';
    }
    return received;
  } finally {
    allowed = false;
    cutoff.dispose();
  }
}
