import { expect, it } from 'vitest';
import { z } from 'zod';

const acquireResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('granted'),
    waitedMs: z.number().nonnegative(),
    effectiveConcurrency: z.int().positive(),
    release: z.function(),
  }),
  z.object({
    kind: z.literal('deferred'),
    reason: z.string().min(1),
    nextEligibleAtMs: z.number().optional(),
  }),
]);

const pacerSchema = z.object({
  acquire: z.custom<
    (request: { estimatedTokens: number; signal?: AbortSignal }) => unknown
  >((value) => typeof value === 'function'),
  recordSuccess: z.custom<() => void>((value) => typeof value === 'function'),
  recordRateLimit: z.custom<(details?: { retryAfterMs?: number }) => unknown>(
    (value) => typeof value === 'function',
  ),
  effectiveConcurrency: z.custom<() => number>(
    (value) => typeof value === 'function',
  ),
  snapshot: z
    .custom<() => unknown>((value) => typeof value === 'function')
    .optional(),
});

const pacerFactorySchema = z.custom<(...args: unknown[]) => unknown>(
  (value) => typeof value === 'function',
);

function createClock(startMs = 0) {
  let now = startMs;
  const waits: number[] = [];
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    wait(ms: number) {
      waits.push(ms);
      now += ms;
      return Promise.resolve();
    },
    waits,
  };
}

async function loadPacerFactory() {
  try {
    const loaded: unknown = await import('./rate-limit-pacer.ts');
    if (loaded && typeof loaded === 'object') {
      const factory: unknown = Reflect.get(loaded, 'createRateLimitPacer');
      if (pacerFactorySchema.safeParse(factory).success) {
        return factory as (options: {
          maxConcurrency: number;
          rpm: number;
          tpm: number;
          rpdRemaining: number;
          now: () => number;
          wait: (ms: number, signal?: AbortSignal) => Promise<void>;
          jitter?: () => number;
          baseBackoffMs?: number;
          maxBackoffMs?: number;
        }) => unknown;
      }
    }
  } catch {
    return null;
  }
  return null;
}

it('enforces maxConcurrency, RPM, TPM, and RPD headroom with injected clock', async () => {
  const createRateLimitPacer = await loadPacerFactory();
  expect(
    createRateLimitPacer,
    'Expected apps/worker/src/screening/rate-limit-pacer.ts to export createRateLimitPacer',
  ).not.toBeNull();
  if (!createRateLimitPacer) {
    return;
  }

  const clock = createClock(1_000_000);
  const raw = createRateLimitPacer({
    maxConcurrency: 3,
    rpm: 3,
    tpm: 10_000,
    rpdRemaining: 5,
    now: clock.now,
    wait: (ms: number) => clock.wait(ms),
    jitter: () => 0,
    baseBackoffMs: 1_000,
    maxBackoffMs: 16_000,
  });
  const parsedPacer = pacerSchema.safeParse(raw);
  expect(parsedPacer.success).toBe(true);
  if (!parsedPacer.success) {
    return;
  }
  const pacer = parsedPacer.data;

  // 1. maxConcurrency and RPM saturation: 3 acquisitions fill the minute window.
  const first = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 1_000 }),
  );
  const second = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 1_000 }),
  );
  const third = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 1_000 }),
  );
  expect(first.kind).toBe('granted');
  expect(second.kind).toBe('granted');
  expect(third.kind).toBe('granted');
  expect(pacer.effectiveConcurrency()).toBe(3);

  if (
    first.kind !== 'granted' ||
    second.kind !== 'granted' ||
    third.kind !== 'granted'
  ) {
    return;
  }

  // Release slots so the next acquisition is gated strictly by RPM / TPM.
  first.release();
  second.release();
  third.release();

  // 2. RPM saturation: 4th request in the same minute must wait until window slides.
  const fourth = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 1_000 }),
  );
  expect(fourth.kind).toBe('granted');
  expect(clock.waits.at(-1)).toBeGreaterThanOrEqual(60_000);
  if (fourth.kind === 'granted') {
    pacer.recordSuccess();
    fourth.release();
  }

  // 3. TPM spike: large vacancy + profile exceeding remaining TPM triggers deterministic wait.
  clock.waits.length = 0;
  const spike = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 9_500 }),
  );
  expect(spike.kind).toBe('granted');
  if (spike.kind === 'granted') {
    // Wait until TPM window frees capacity for a 9,500-token request.
    expect(spike.waitedMs).toBeGreaterThan(0);
    pacer.recordSuccess();
    spike.release();
  }

  // 4. 429 with Retry-After: step down effective concurrency and honor Retry-After.
  pacer.recordRateLimit({ retryAfterMs: 5_000 });
  expect(pacer.effectiveConcurrency()).toBeLessThan(3);

  const afterLimit = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 500 }),
  );
  if (afterLimit.kind === 'granted') {
    expect(afterLimit.waitedMs).toBeGreaterThanOrEqual(5_000);
    afterLimit.release();
  } else {
    expect(afterLimit.reason).toMatch(/cooldown|rate/u);
    expect(afterLimit.nextEligibleAtMs).toBeGreaterThanOrEqual(
      clock.now() + 5_000,
    );
  }

  // 5. Gradual concurrency recovery after consecutive successes.
  clock.advance(60_000);
  const reduced = Number(pacer.effectiveConcurrency());
  for (let i = 0; i < 4; i += 1) {
    pacer.recordSuccess();
  }
  expect(Number(pacer.effectiveConcurrency())).toBeGreaterThan(reduced);

  // 6. RPD exhaustion: 6th request beyond rpdRemaining: 5 must defer without dispatching.
  const exhausted = acquireResultSchema.parse(
    await pacer.acquire({ estimatedTokens: 500 }),
  );
  expect(exhausted.kind).toBe('deferred');
  if (exhausted.kind === 'deferred') {
    expect(exhausted.reason).toMatch(/rpd|quota|exhaust/u);
  }
});
