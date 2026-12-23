export interface RateLimitPacerOptions {
  readonly maxConcurrency: number;
  readonly rpm: number;
  readonly rps?: number;
  readonly tpm: number;
  readonly rpdRemaining: number;
  readonly now: () => number;
  readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly jitter?: () => number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly recoverySuccesses?: number;
}

export type RateLimitAcquireResult =
  | {
      readonly kind: 'granted';
      readonly waitedMs: number;
      readonly effectiveConcurrency: number;
      readonly release: () => void;
    }
  | {
      readonly kind: 'deferred';
      readonly reason: string;
      readonly nextEligibleAtMs?: number;
    };

export interface RateLimitEvent {
  readonly backoffMs: number;
  readonly nextEligibleAtMs: number;
  readonly effectiveConcurrency: number;
}

export interface RateLimitPacerSnapshot {
  readonly inFlight: number;
  readonly effectiveConcurrency: number;
  readonly rpdRemaining: number;
  readonly cooldownUntilMs: number;
}

export interface RateLimitPacer {
  acquire(request: {
    readonly estimatedTokens: number;
    readonly signal?: AbortSignal;
  }): Promise<RateLimitAcquireResult>;
  recordSuccess(): void;
  recordRateLimit(details?: {
    readonly retryAfterMs?: number;
    readonly refundRpd?: boolean;
  }): RateLimitEvent;
  effectiveConcurrency(): number;
  snapshot(): RateLimitPacerSnapshot;
}

const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

export function createRateLimitPacer(
  options: RateLimitPacerOptions,
): RateLimitPacer {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
  const rpm = Math.max(1, Math.floor(options.rpm));
  const rps =
    options.rps === undefined
      ? undefined
      : Math.max(1, Math.floor(options.rps));
  const tpm = Math.max(1, Math.floor(options.tpm));
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 1_000);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 16_000);
  const recoverySuccesses = Math.max(
    1,
    Math.floor(options.recoverySuccesses ?? 3),
  );
  const jitter = options.jitter ?? Math.random;

  let currentConcurrency = maxConcurrency;
  let inFlight = 0;
  let rpdUsed = 0;
  let cooldownUntilMs = 0;
  let consecutiveRateLimits = 0;
  let consecutiveSuccesses = 0;

  const requestTimes: number[] = [];
  const secondTimes: number[] = [];
  const tokenEntries: { at: number; tokens: number }[] = [];
  const slotWaiters: (() => void)[] = [];

  function prune(nowMs: number) {
    const minuteCutoff = nowMs - MINUTE_MS;
    while (requestTimes.length > 0 && (requestTimes[0] ?? 0) <= minuteCutoff) {
      requestTimes.shift();
    }
    while (
      tokenEntries.length > 0 &&
      (tokenEntries[0]?.at ?? 0) <= minuteCutoff
    ) {
      tokenEntries.shift();
    }
    const secondCutoff = nowMs - SECOND_MS;
    while (secondTimes.length > 0 && (secondTimes[0] ?? 0) <= secondCutoff) {
      secondTimes.shift();
    }
  }

  function tokenWaitMs(nowMs: number, estimatedTokens: number): number {
    const tokensNeeded = Math.min(estimatedTokens, tpm);
    let usedTokens = 0;
    for (const entry of tokenEntries) {
      usedTokens += entry.tokens;
    }
    if (usedTokens + tokensNeeded <= tpm || tokenEntries.length === 0) {
      return 0;
    }
    let projected = usedTokens;
    for (const entry of tokenEntries) {
      projected -= entry.tokens;
      if (projected + tokensNeeded <= tpm) {
        return Math.max(0, entry.at + MINUTE_MS - nowMs);
      }
    }
    const oldest = tokenEntries[0];
    return oldest ? Math.max(0, oldest.at + MINUTE_MS - nowMs) : 0;
  }

  function waitForSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        signal?.removeEventListener('abort', done);
        resolve();
      };
      slotWaiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  function notifySlotWaiters() {
    while (inFlight < currentConcurrency && slotWaiters.length > 0) {
      const next = slotWaiters.shift();
      next?.();
    }
  }

  async function acquire(request: {
    readonly estimatedTokens: number;
    readonly signal?: AbortSignal;
  }): Promise<RateLimitAcquireResult> {
    const estimatedTokens = Math.max(0, Math.ceil(request.estimatedTokens));
    let waitedMs = 0;

    for (;;) {
      if (request.signal?.aborted) {
        return { kind: 'deferred', reason: 'command_deadline_exceeded' };
      }
      const nowMs = options.now();
      if (cooldownUntilMs > nowMs) {
        return {
          kind: 'deferred',
          reason: 'quota_cooldown',
          nextEligibleAtMs: cooldownUntilMs,
        };
      }
      if (rpdUsed >= options.rpdRemaining) {
        return { kind: 'deferred', reason: 'rpd_exhausted' };
      }

      prune(nowMs);

      if (inFlight >= currentConcurrency) {
        await waitForSlot(request.signal);
        continue;
      }

      let windowWait = 0;
      if (requestTimes.length >= rpm && requestTimes[0] !== undefined) {
        windowWait = Math.max(windowWait, requestTimes[0] + MINUTE_MS - nowMs);
      }
      if (
        rps !== undefined &&
        secondTimes.length >= rps &&
        secondTimes[0] !== undefined
      ) {
        windowWait = Math.max(windowWait, secondTimes[0] + SECOND_MS - nowMs);
      }
      windowWait = Math.max(windowWait, tokenWaitMs(nowMs, estimatedTokens));

      if (windowWait > 0) {
        await options.wait(windowWait, request.signal);
        waitedMs += windowWait;
        continue;
      }

      const grantAt = options.now();
      inFlight += 1;
      rpdUsed += 1;
      requestTimes.push(grantAt);
      secondTimes.push(grantAt);
      if (estimatedTokens > 0) {
        tokenEntries.push({ at: grantAt, tokens: estimatedTokens });
      }

      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        inFlight = Math.max(0, inFlight - 1);
        notifySlotWaiters();
      };

      return {
        kind: 'granted',
        waitedMs,
        effectiveConcurrency: currentConcurrency,
        release,
      };
    }
  }

  function recordSuccess() {
    consecutiveRateLimits = 0;
    consecutiveSuccesses += 1;
    if (
      currentConcurrency < maxConcurrency &&
      consecutiveSuccesses >= recoverySuccesses
    ) {
      currentConcurrency = Math.min(maxConcurrency, currentConcurrency + 1);
      consecutiveSuccesses = 0;
      notifySlotWaiters();
    }
  }

  function recordRateLimit(details?: {
    readonly retryAfterMs?: number;
    readonly refundRpd?: boolean;
  }): RateLimitEvent {
    consecutiveSuccesses = 0;
    consecutiveRateLimits += 1;
    if (details?.refundRpd) {
      rpdUsed = Math.max(0, rpdUsed - 1);
    }
    currentConcurrency = Math.max(1, Math.floor(currentConcurrency / 2));

    const expMs = Math.min(
      maxBackoffMs,
      baseBackoffMs * 2 ** (consecutiveRateLimits - 1),
    );
    const sample = jitter();
    const clampedJitter = Number.isFinite(sample)
      ? Math.min(1, Math.max(0, sample))
      : 0;
    const jitteredMs = Math.round(expMs * (1 + clampedJitter * 0.25));
    const retryAfterMs =
      details?.retryAfterMs !== undefined &&
      Number.isFinite(details.retryAfterMs)
        ? Math.max(0, Math.ceil(details.retryAfterMs))
        : 0;
    const backoffMs = Math.max(retryAfterMs, jitteredMs);
    const nextEligibleAtMs = options.now() + backoffMs;
    cooldownUntilMs = Math.max(cooldownUntilMs, nextEligibleAtMs);

    return {
      backoffMs,
      nextEligibleAtMs,
      effectiveConcurrency: currentConcurrency,
    };
  }

  return {
    acquire,
    recordSuccess,
    recordRateLimit,
    effectiveConcurrency: () => currentConcurrency,
    snapshot: () => ({
      inFlight,
      effectiveConcurrency: currentConcurrency,
      rpdRemaining: Math.max(0, options.rpdRemaining - rpdUsed),
      cooldownUntilMs,
    }),
  };
}
