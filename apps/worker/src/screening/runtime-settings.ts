import { screeningLimits } from '@job-scout/core';
import { z } from 'zod';

export interface ScreeningRuntimeSettings {
  readonly directRanking: boolean;
  readonly maxConcurrency: number;
  readonly rpm: number;
  readonly tpm: number;
  readonly attemptTimeoutMs: number;
  readonly maxCooldownWaitMs: number;
  readonly workUnavailableRetries: number;
  readonly trace: boolean;
}

export const defaultScreeningRuntimeSettings: ScreeningRuntimeSettings =
  Object.freeze({
    directRanking: true,
    maxConcurrency: screeningLimits.maxConcurrency,
    rpm: 10,
    tpm: 250_000,
    attemptTimeoutMs: 60_000,
    maxCooldownWaitMs: 65_000,
    workUnavailableRetries: 4,
    trace: false,
  });

function boundedInt(min: number, max: number, fallback: number) {
  return z
    .string()
    .trim()
    .optional()
    .transform((raw) => {
      if (raw === undefined || raw === '') {
        return fallback;
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed)) {
        return fallback;
      }
      return Math.min(max, Math.max(min, parsed));
    });
}

const envSchema = z.object({
  JOBSCOUT_DIRECT_RANKING: z
    .string()
    .trim()
    .optional()
    .transform((raw) => raw !== '0' && raw !== 'false'),
  JOBSCOUT_SCREENING_MAX_CONCURRENCY: boundedInt(
    1,
    screeningLimits.maxConcurrency,
    defaultScreeningRuntimeSettings.maxConcurrency,
  ),
  JOBSCOUT_SCREENING_RPM: boundedInt(
    1,
    600,
    defaultScreeningRuntimeSettings.rpm,
  ),
  JOBSCOUT_SCREENING_TPM: boundedInt(
    1_000,
    10_000_000,
    defaultScreeningRuntimeSettings.tpm,
  ),
  JOBSCOUT_SCREENING_ATTEMPT_TIMEOUT_MS: boundedInt(
    5_000,
    180_000,
    defaultScreeningRuntimeSettings.attemptTimeoutMs,
  ),
  JOBSCOUT_SCREENING_MAX_COOLDOWN_WAIT_MS: boundedInt(
    0,
    300_000,
    defaultScreeningRuntimeSettings.maxCooldownWaitMs,
  ),
  JOBSCOUT_SCREENING_WORK_UNAVAILABLE_RETRIES: boundedInt(
    0,
    10,
    defaultScreeningRuntimeSettings.workUnavailableRetries,
  ),
  JOBSCOUT_TRACE: z
    .string()
    .trim()
    .optional()
    .transform((raw) => raw === '1' || raw === 'true'),
});

export function loadScreeningRuntimeSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Partial<ScreeningRuntimeSettings>,
): ScreeningRuntimeSettings {
  const parsed = envSchema.parse(env);
  const base: ScreeningRuntimeSettings = {
    directRanking: parsed.JOBSCOUT_DIRECT_RANKING,
    maxConcurrency: parsed.JOBSCOUT_SCREENING_MAX_CONCURRENCY,
    rpm: parsed.JOBSCOUT_SCREENING_RPM,
    tpm: parsed.JOBSCOUT_SCREENING_TPM,
    attemptTimeoutMs: parsed.JOBSCOUT_SCREENING_ATTEMPT_TIMEOUT_MS,
    maxCooldownWaitMs: parsed.JOBSCOUT_SCREENING_MAX_COOLDOWN_WAIT_MS,
    workUnavailableRetries: parsed.JOBSCOUT_SCREENING_WORK_UNAVAILABLE_RETRIES,
    trace: parsed.JOBSCOUT_TRACE,
  };
  if (!overrides) {
    return base;
  }
  const clamp = (
    value: number | undefined,
    min: number,
    max: number,
    fallback: number,
  ) => {
    if (value === undefined || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, Math.floor(value)));
  };
  return {
    directRanking: overrides.directRanking ?? base.directRanking,
    maxConcurrency: clamp(
      overrides.maxConcurrency,
      1,
      screeningLimits.maxConcurrency,
      base.maxConcurrency,
    ),
    rpm: clamp(overrides.rpm, 1, 600, base.rpm),
    tpm: clamp(overrides.tpm, 1_000, 10_000_000, base.tpm),
    attemptTimeoutMs: clamp(
      overrides.attemptTimeoutMs,
      5_000,
      180_000,
      base.attemptTimeoutMs,
    ),
    maxCooldownWaitMs: clamp(
      overrides.maxCooldownWaitMs,
      0,
      300_000,
      base.maxCooldownWaitMs,
    ),
    workUnavailableRetries: clamp(
      overrides.workUnavailableRetries,
      0,
      10,
      base.workUnavailableRetries,
    ),
    trace: overrides.trace ?? base.trace,
  };
}

export function traceScreeningStep(
  enabled: boolean,
  step: string,
  recordId?: string,
  extra?: string,
) {
  if (!enabled) {
    return;
  }
  const idPart = recordId ? ' id=' + recordId.slice(0, 8) : '';
  const extraPart = extra ? ' ' + extra : '';
  process.stderr.write(
    '[trace ' +
      new Date().toISOString() +
      '] ' +
      step +
      idPart +
      extraPart +
      '\n',
  );
}
