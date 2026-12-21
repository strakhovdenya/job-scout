import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadRuntimeConfig } from '@job-scout/core';
import { assertLocalEmulatorTarget, probeEmulator } from '@job-scout/firestore';
import { onTestFinished } from 'vitest';
import { z } from 'zod';

const execute = promisify(execFile);
const target = loadRuntimeConfig({
  JOBSCOUT_ENV: 'test',
  JOBSCOUT_PROVIDER_MODE: 'offline',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8083',
  GOOGLE_CLOUD_PROJECT: 'demo-job-scout-first-test',
});
const hubUrl = 'http://127.0.0.1:4403';
const dataRoot = '/home/node/emulator/data';
const image = 'job-scout-firestore-emulator:local';
const ports = z
  .array(z.object({ HostIp: z.literal('127.0.0.1'), HostPort: z.string() }))
  .length(1);
const containerDescription = z.tuple([
  z.object({
    Id: z.string(),
    Config: z.object({ Image: z.literal(image), Env: z.array(z.string()) }),
    State: z.object({ StartedAt: z.string() }),
    Mounts: z.tuple([
      z.object({
        Type: z.literal('volume'),
        Name: z.string(),
        Destination: z.literal(dataRoot),
      }),
    ]),
    NetworkSettings: z.object({
      Ports: z.object({ '8080/tcp': ports, '4400/tcp': ports }),
    }),
  }),
]);

export async function persistentFixture() {
  const { stdout } = await execute(
    'docker',
    [
      'run',
      '--detach',
      '--pull',
      'never',
      '--publish',
      '127.0.0.1:8083:8080',
      '--publish',
      '127.0.0.1:4403:4400',
      '--mount',
      'type=volume,destination=' + dataRoot,
      '-e',
      'GOOGLE_CLOUD_PROJECT=' + target.googleCloudProject,
      '-e',
      'EMULATOR_PERSIST=true',
      '-e',
      'FIREBASE_CLI_DISABLE_TELEMETRY=1',
      image,
    ],
    { timeout: 20_000 },
  );
  const id = z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .parse(stdout.trim());
  onTestFinished(async () => {
    await execute('docker', ['rm', '--force', '--volumes', id], {
      timeout: 20_000,
    });
  });

  async function inspectStore() {
    const result = await execute('docker', ['inspect', id], { timeout: 5_000 });
    const [instance] = containerDescription.parse(JSON.parse(result.stdout));
    const bindings = instance.NetworkSettings.Ports;
    if (
      instance.Id !== id ||
      bindings['8080/tcp'][0]?.HostPort !== '8083' ||
      bindings['4400/tcp'][0]?.HostPort !== '4403' ||
      !instance.Config.Env.includes(
        'GOOGLE_CLOUD_PROJECT=' + target.googleCloudProject,
      ) ||
      !instance.Config.Env.includes('EMULATOR_PERSIST=true')
    ) {
      throw new Error('Unverified disposable persistent Emulator');
    }
    return {
      processId: instance.State.StartedAt,
      volumeId: instance.Mounts[0].Name,
      hubUrl,
      storageRoot: dataRoot,
    };
  }

  async function ready() {
    const started = Date.now();
    const store = await inspectStore();
    while (Date.now() - started < 20_000) {
      try {
        await probeEmulator(assertLocalEmulatorTarget(target));
        const hub = await fetch(hubUrl + '/emulators', {
          redirect: 'error',
          signal: AbortSignal.timeout(1_000),
        });
        const observed = z.object({
          firestore: z.object({ port: z.literal(8080) }),
        });
        if (hub.ok && observed.safeParse(await hub.json()).success) {
          return store;
        }
      } catch {
        // The freshly started Emulator imports before opening its listeners.
      }
      await sleep(250);
    }
    throw new Error('Disposable persistent Emulator did not become ready');
  }

  const store = await ready();
  return {
    target,
    store,
    inspectStore,
    async restart() {
      await execute('docker', ['restart', '--timeout', '60', id], {
        timeout: 70_000,
      });
      const current = await ready();
      await execute(
        'docker',
        ['exec', id, 'test', '-f', dataRoot + '/firebase-export-metadata.json'],
        { timeout: 5_000 },
      );
      return current;
    },
  };
}
