import { screeningLimits } from '@job-scout/core';
import { describe, expect, it } from 'vitest';
import {
  defaultScreeningRuntimeSettings,
  loadScreeningRuntimeSettings,
} from './runtime-settings.ts';

describe('loadScreeningRuntimeSettings', () => {
  it('returns safe cloud defaults when environment variables are absent', () => {
    expect(loadScreeningRuntimeSettings({})).toEqual(
      defaultScreeningRuntimeSettings,
    );
  });

  it('parses valid cloud environment variables and enables trace', () => {
    const settings = loadScreeningRuntimeSettings({
      JOBSCOUT_DIRECT_RANKING: '0',
      JOBSCOUT_SCREENING_MAX_CONCURRENCY: '2',
      JOBSCOUT_SCREENING_RPM: '30',
      JOBSCOUT_SCREENING_TPM: '500000',
      JOBSCOUT_SCREENING_ATTEMPT_TIMEOUT_MS: '45000',
      JOBSCOUT_SCREENING_MAX_COOLDOWN_WAIT_MS: '90000',
      JOBSCOUT_SCREENING_WORK_UNAVAILABLE_RETRIES: '6',
      JOBSCOUT_TRACE: '1',
    });

    expect(settings).toEqual({
      directRanking: false,
      maxConcurrency: 2,
      rpm: 30,
      tpm: 500_000,
      attemptTimeoutMs: 45_000,
      maxCooldownWaitMs: 90_000,
      workUnavailableRetries: 6,
      trace: true,
    });
  });

  it('clamps out-of-range values and falls back on invalid integers', () => {
    const settings = loadScreeningRuntimeSettings({
      JOBSCOUT_SCREENING_MAX_CONCURRENCY: '99',
      JOBSCOUT_SCREENING_RPM: '0',
      JOBSCOUT_SCREENING_TPM: 'not-a-number',
      JOBSCOUT_SCREENING_ATTEMPT_TIMEOUT_MS: '1000',
      JOBSCOUT_SCREENING_MAX_COOLDOWN_WAIT_MS: '999999',
      JOBSCOUT_SCREENING_WORK_UNAVAILABLE_RETRIES: '-5',
      JOBSCOUT_TRACE: 'false',
    });

    expect(settings).toEqual({
      directRanking: true,
      maxConcurrency: screeningLimits.maxConcurrency,
      rpm: 1,
      tpm: defaultScreeningRuntimeSettings.tpm,
      attemptTimeoutMs: 5_000,
      maxCooldownWaitMs: 300_000,
      workUnavailableRetries: 0,
      trace: false,
    });
  });

  it('applies explicit overrides on top of environment settings with bounds', () => {
    const settings = loadScreeningRuntimeSettings(
      {
        JOBSCOUT_SCREENING_RPM: '15',
        JOBSCOUT_TRACE: 'true',
      },
      {
        rpm: 20,
        maxCooldownWaitMs: 120_000,
        trace: false,
      },
    );

    expect(settings.rpm).toBe(20);
    expect(settings.maxCooldownWaitMs).toBe(120_000);
    expect(settings.trace).toBe(false);
  });
});
