import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repository = fileURLToPath(new URL('../', import.meta.url));

const resolveIntegrationEnvironment = `
  import { createVitest } from 'vitest/node';

  const vitest = await createVitest(
    { config: 'vitest.config.ts', project: 'integration', watch: false, api: false },
    { server: { ws: false } },
  );
  try {
    const { env } = vitest.getProjectByName('integration').config;
    process.stdout.write(JSON.stringify({
      JOBSCOUT_ENV: env?.JOBSCOUT_ENV,
      JOBSCOUT_PROVIDER_MODE: env?.JOBSCOUT_PROVIDER_MODE,
      GOOGLE_CLOUD_PROJECT: env?.GOOGLE_CLOUD_PROJECT,
      FIRESTORE_EMULATOR_HOST: env?.FIRESTORE_EMULATOR_HOST,
    }));
  } finally {
    await vitest.close();
  }
`;

it('pins the integration fixture target over inherited environment values', () => {
  const resolved = execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', resolveIntegrationEnvironment],
    {
      cwd: repository,
      encoding: 'utf8',
      env: { ...process.env, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081' },
      timeout: 10_000,
    },
  );

  expect(JSON.parse(resolved)).toEqual({
    JOBSCOUT_ENV: 'test',
    JOBSCOUT_PROVIDER_MODE: 'offline',
    GOOGLE_CLOUD_PROJECT: 'demo-job-scout-test',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  });
}, 15_000);
