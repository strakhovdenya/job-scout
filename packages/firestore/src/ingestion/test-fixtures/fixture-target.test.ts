import { expect, it, vi } from 'vitest';
import { fixtureEnvironment, withFixtureTarget } from './fixture-target.ts';

it.each([
  ['JOBSCOUT_ENV', 'local'],
  ['JOBSCOUT_PROVIDER_MODE', 'live_sources'],
  ['GOOGLE_CLOUD_PROJECT', 'demo-job-scout'],
  ['FIRESTORE_EMULATOR_HOST', '127.0.0.1:8090'],
  ['JOBSCOUT_ENV', undefined],
  ['JOBSCOUT_PROVIDER_MODE', undefined],
  ['GOOGLE_CLOUD_PROJECT', undefined],
  ['FIRESTORE_EMULATOR_HOST', undefined],
  ['JOBSCOUT_MOCK_AUTH', 'invalid'],
])('rejects %s=%s before fixture effects', (key, value) => {
  const env = { ...fixtureEnvironment, [key]: value };
  const createClient = vi.fn();
  const createVerifier = vi.fn();
  const probe = vi.fn();
  const reset = vi.fn();
  const terminate = vi.fn();

  expect(() => {
    withFixtureTarget(env, () => {
      createClient();
      createVerifier();
      probe();
      reset();
    });
  }).toThrow(key);
  expect(() => {
    withFixtureTarget(env, () => {
      reset();
      terminate();
    });
  }).toThrow(key);

  expect(createClient).not.toHaveBeenCalled();
  expect(createVerifier).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
});

it('passes the resolved isolated fixture configuration to the effect', () => {
  const effect = vi.fn();
  withFixtureTarget(fixtureEnvironment, effect);

  expect(effect).toHaveBeenCalledExactlyOnceWith({
    environment: 'test',
    providerMode: 'offline',
    googleCloudProject: 'demo-job-scout-test',
    firestore: { mode: 'emulator', emulatorHost: '127.0.0.1:8080' },
    mockAuth: false,
    aiBudget: null,
  });
});
