import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { TLSSocket } from 'node:tls';
import {
  freezeScreeningData,
  hashIngestionJson,
  rankingDecisionsAuthority,
  rankingDecisionsEndpoint,
  rankingDecisionsInputLimit,
  rankingDecisionsModel,
  rankingDecisionsPath,
  rankingDecisionsMeterBindingSchema,
  rankingDecisionsWitness,
  recognizesRankingDecisionsInput,
  reconstructRankingDecisionsRequestV1,
  screeningQuotaIdSchema,
  type RankingDecisionsInputV1,
  type RankingDecisionsRequest,
  type Result,
  type ScreeningCharge,
} from '@job-scout/core';
import type {
  GroqOfflineTransport,
  GroqScreeningControls,
  GroqScreeningProfile,
} from './screening-transport/groq-contracts.ts';
import {
  boundedResponse,
  isPublicProviderIpv4,
} from './screening-transport/groq-https.ts';
import { controlCutoff } from './screening-request.ts';
import { decodeRankingDecisionsResponseV1 } from './ranking-decisions-response.ts';

type Wire = NonNullable<
  ReturnType<typeof reconstructRankingDecisionsRequestV1>
>;
export interface LiveDecisionsTransport {
  readonly resolve: (hostname: string, signal: AbortSignal) => Promise<string>;
  readonly send?: (request: {
    url: string;
    address: string;
    method: 'POST';
    body: Uint8Array;
  }) => Promise<string>;
}
type Controls = Omit<GroqScreeningControls, 'basis' | 'offlineTransport'> & {
  readonly attemptId: string;
} & (
    | {
        readonly offlineTransport: GroqOfflineTransport;
        readonly liveTransport?: never;
      }
    | {
        readonly offlineTransport?: never;
        readonly liveTransport: LiveDecisionsTransport;
      }
  );

interface PreparedDecisions {
  readonly request: RankingDecisionsRequest;
  readonly charge: ScreeningCharge;
}
const preparations = new WeakMap<
  PreparedDecisions,
  { wire: Wire; input: RankingDecisionsInputV1 }
>();
const syntheticProject = 'synthetic-unbilled-gemini-project';

export function prepareRankingDecisionsAttemptV1(
  input: RankingDecisionsInputV1,
  profile: GroqScreeningProfile,
  providerProjectId: string = syntheticProject,
): Result<PreparedDecisions> {
  const binding = rankingDecisionsMeterBindingSchema.safeParse({
    providerProjectId,
    model: profile.model,
    endpoint: rankingDecisionsEndpoint,
  });
  if (
    !recognizesRankingDecisionsInput(input) ||
    !binding.success ||
    profile.model !== rankingDecisionsModel ||
    profile.maxCompletionTokens !== 0 ||
    !Number.isSafeInteger(profile.maxInputTokens) ||
    profile.maxInputTokens > rankingDecisionsInputLimit
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_contract_failure', field: 'request' },
    };
  }
  const wire = reconstructRankingDecisionsRequestV1(
    input.rankingInputText,
    input.spanMap,
  );
  if (!wire || wire.charge.inputTokens > profile.maxInputTokens) {
    return {
      kind: 'unresolved',
      problem: { code: 'request_too_large', field: 'request' },
    };
  }
  const value = freezeScreeningData({
    request: rankingDecisionsWitness(wire, binding.data),
    charge: wire.charge,
  });
  preparations.set(value, { wire, input });
  return { kind: 'ok', value };
}

function offlineCa(transport: GroqOfflineTransport | undefined) {
  if (
    !transport ||
    !Number.isInteger(transport.port) ||
    transport.port <= 0 ||
    transport.port > 65535 ||
    !transport.ca ||
    transport.ca.length > 32_768
  ) {
    return false;
  }
  try {
    return new X509Certificate(transport.ca).ca;
  } catch {
    return false;
  }
}

export async function runRankingDecisionsAttemptV1(
  prepared: PreparedDecisions,
  controls: Controls,
) {
  const state = preparations.get(prepared);
  const {
    signal: parent,
    now,
    offlineTransport,
    liveTransport,
    executionDeadlineMs: deadline,
    cleanupDeadlineMs,
    attemptId,
  } = controls;
  const receiptWithoutStart = {
    delivery: 'unsent',
    observedStart: false,
    completion: 'unproven',
    envelope: null,
    disposition: 'unsent',
    terminal: 'unproven',
    metering: {
      kind: 'absent',
      exact: {},
      lowerBound: {},
      unrepresentable: [],
    },
  } as const;
  const unsent = { receipt: receiptWithoutStart, observation: null };
  const beganAt = now();
  if (
    !state ||
    (!liveTransport && !offlineCa(offlineTransport)) ||
    !screeningQuotaIdSchema.safeParse(attemptId).success ||
    !(
      liveTransport ? /^[A-Za-z0-9._-]{1,256}$/u : /^synthetic-[\w-]{1,128}$/u
    ).test(controls.credential) ||
    ![beganAt, deadline, cleanupDeadlineMs].every(Number.isFinite) ||
    deadline <= beganAt ||
    cleanupDeadlineMs < deadline ||
    parent.aborted
  ) {
    return unsent;
  }
  const local = new AbortController();
  const signal = AbortSignal.any([parent, local.signal]);
  const cutoff = controlCutoff(signal);
  const timer = setTimeout(
    () => {
      local.abort();
    },
    Math.min(180_000, deadline - beganAt),
  );
  const open = () => !signal.aborted && now() >= beganAt && now() < deadline;
  const wire = state.wire;
  const body = Buffer.from(wire.body, 'utf8');
  const expected = {
    attemptId,
    bodySha256: prepared.request.bodySha256,
    questions: wire.questions,
    spanMap: state.input.spanMap,
  };
  const response = Promise.withResolvers<Awaited<
    ReturnType<typeof boundedResponse>
  > | null>();
  let allowed = true;
  const dispatch = { sent: false, started: false };
  try {
    const address = await Promise.race([
      cutoff.promise,
      (liveTransport ?? offlineTransport).resolve(
        rankingDecisionsAuthority,
        signal,
      ),
    ]);
    if (
      address === null ||
      !(liveTransport
        ? isPublicProviderIpv4(address)
        : address === '127.0.0.1') ||
      !open()
    ) {
      return unsent;
    }
    await Promise.race([
      cutoff.promise,
      controls.authorizeAndStart((permit) => {
        const current = () =>
          open() &&
          permit.isCurrent() &&
          !permit.signal.aborted &&
          Number.isFinite(permit.expiresAtMs) &&
          now() < permit.expiresAtMs;
        if (!allowed || !current()) {
          return false;
        }
        allowed = false;
        dispatch.started = true;
        const send = liveTransport?.send;
        if (send) {
          dispatch.sent = true;
          void send({
            url: rankingDecisionsEndpoint,
            address,
            method: 'POST',
            body: Buffer.from(body),
          }).then(
            (reply) => {
              if (Buffer.byteLength(reply) > 64 * 1024) {
                response.resolve(null);
                return;
              }
              response.resolve({
                status: 200,
                interrupted: false,
                retryAfter: undefined,
                body: Buffer.from(reply),
              });
            },
            () => {
              response.resolve(null);
            },
          );
          return true;
        }
        const outgoing = request({
          hostname: address,
          port: offlineTransport?.port ?? 443,
          servername: rankingDecisionsAuthority,
          path: rankingDecisionsPath,
          method: 'POST',
          headers: {
            host: rankingDecisionsAuthority,
            'content-type': 'application/json',
            'content-length': String(body.length),
            'x-goog-api-key': controls.credential,
            'accept-encoding': 'identity',
            connection: 'close',
          },
          agent: false,
          ...(offlineTransport ? { ca: offlineTransport.ca } : {}),
          rejectUnauthorized: true,
          maxHeaderSize: 16 * 1024,
          signal: AbortSignal.any([signal, permit.signal]),
        });
        outgoing.once('socket', (socket) => {
          if (!(socket instanceof TLSSocket)) {
            outgoing.destroy();
            return;
          }
          socket.once('secureConnect', () => {
            if (!socket.authorized || !current()) {
              outgoing.destroy();
              return;
            }
            try {
              offlineTransport?.observeStart({
                method: 'POST',
                origin: 'https://' + rankingDecisionsAuthority,
                path: rankingDecisionsPath,
                model: rankingDecisionsModel,
                bodySha256: prepared.request.bodySha256,
                bodyBytes: body.length,
                identitySha256: hashIngestionJson(prepared.request),
                address,
              });
              if (!current()) {
                outgoing.destroy();
                return;
              }
              dispatch.sent = true;
              outgoing.end(body);
            } catch {
              outgoing.destroy();
            }
          });
        });
        let received = false;
        outgoing.once('response', (incoming) => {
          received = true;
          const retryAfter = incoming.headersDistinct['retry-after'];
          void boundedResponse(
            incoming,
            (status) =>
              status === 200 ||
              status === 400 ||
              status === 429 ||
              status >= 500,
          ).then(
            (value) => {
              response.resolve({
                ...value,
                retryAfter:
                  retryAfter?.length === 1 ? retryAfter[0] : undefined,
              });
            },
            () => {
              response.resolve(null);
            },
          );
        });
        outgoing.once('error', () => {
          response.resolve(null);
        });
        outgoing.once('upgrade', (_incoming, socket) => {
          socket.destroy();
          response.resolve(null);
        });
        outgoing.once('close', () => {
          if (!received) {
            response.resolve(null);
          }
        });
        return true;
      }),
    ]);
    allowed = false;
    if (!dispatch.started) {
      return unsent;
    }
    const received = await Promise.race([cutoff.promise, response.promise]);
    if (!dispatch.sent) {
      return unsent;
    }
    const completed = received && !received.interrupted ? received : null;
    const decoded = decodeRankingDecisionsResponseV1(expected, {
      attemptId,
      bodySha256: prepared.request.bodySha256,
      status: completed?.status ?? 0,
      body: completed?.body ?? null,
    });
    const retryAfter = completed?.retryAfter;
    const timing =
      completed?.status === 429 && retryAfter && /^\d{1,9}$/u.test(retryAfter)
        ? { retryAfterMs: Number(retryAfter) * 1000 }
        : {};
    const disposition =
      !completed && !open() ? 'timeout' : decoded.receipt.disposition;
    return {
      receipt: {
        ...decoded.receipt,
        ...timing,
        disposition,
        observedStart: true,
      },
      observation: open() ? decoded.observation : null,
    };
  } catch {
    if (!dispatch.sent) {
      return unsent;
    }
    return {
      receipt: {
        ...receiptWithoutStart,
        delivery: 'possible' as const,
        observedStart: true,
        disposition: 'transport_failure' as const,
      },
      observation: null,
    };
  } finally {
    allowed = false;
    clearTimeout(timer);
    cutoff.dispose();
    local.abort();
  }
}
