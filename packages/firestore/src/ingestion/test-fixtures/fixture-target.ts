import { loadRuntimeConfig, type RuntimeConfig } from '@job-scout/core';

export const fixtureEnvironment = {
  JOBSCOUT_ENV: 'test',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
} as const;

type Environment = Readonly<Record<string, string | undefined>>;

export function withFixtureTarget<T>(
  env: Environment,
  effect: (config: RuntimeConfig) => T,
): T {
  for (const [key, expected] of Object.entries(fixtureEnvironment)) {
    if (env[key] !== expected) {
      throw new Error(`Invalid Firestore fixture target: ${key}`);
    }
  }

  const config = loadRuntimeConfig(env);
  if (
    config.environment !== fixtureEnvironment.JOBSCOUT_ENV ||
    config.providerMode !== fixtureEnvironment.JOBSCOUT_PROVIDER_MODE ||
    config.googleCloudProject !== fixtureEnvironment.GOOGLE_CLOUD_PROJECT ||
    config.firestore.mode !== 'emulator' ||
    config.firestore.emulatorHost !== fixtureEnvironment.FIRESTORE_EMULATOR_HOST
  ) {
    throw new Error(
      'Resolved runtime configuration is not the Firestore fixture',
    );
  }

  return effect(config);
}
