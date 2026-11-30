import { loadRuntimeConfig, type RuntimeConfig } from '@job-scout/core';

export const runFixtureEnvironment = {
  JOBSCOUT_ENV: 'test',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
} as const;

export function withRunFixture<T>(
  env: Readonly<Record<string, string | undefined>>,
  effect: (config: RuntimeConfig) => T,
): T {
  for (const [key, expected] of Object.entries(runFixtureEnvironment)) {
    if (env[key] !== expected) {
      throw new Error(`Invalid Worker fixture target: ${key}`);
    }
  }
  const config = loadRuntimeConfig(env);
  if (
    config.environment !== 'test' ||
    config.providerMode !== 'offline' ||
    config.googleCloudProject !== 'demo-job-scout-test' ||
    config.firestore.mode !== 'emulator' ||
    config.firestore.emulatorHost !== '127.0.0.1:8080'
  ) {
    throw new Error('Invalid Worker fixture runtime configuration');
  }
  return effect(config);
}
