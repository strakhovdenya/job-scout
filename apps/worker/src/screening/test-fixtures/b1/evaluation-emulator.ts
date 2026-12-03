import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRuntimeConfig } from '@job-scout/core';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  probeEmulator,
  type ScreeningTarget,
} from '@job-scout/firestore';
import { onTestFinished, vi } from 'vitest';
import { z } from 'zod';

const execute = promisify(execFile);
const project = 'demo-job-scout-eval';
const host = '127.0.0.1:8082';
const image = 'job-scout-firestore-emulator:local';
const inspectSchema = z.tuple([
  z.looseObject({
    Id: z.string().regex(/^[a-f0-9]{64}$/),
    State: z.looseObject({
      Running: z.literal(true),
      Pid: z.number().positive(),
    }),
    Mounts: z.array(z.unknown()).length(0),
    Config: z.looseObject({ Env: z.array(z.string()) }),
    NetworkSettings: z.looseObject({
      Ports: z.record(
        z.string(),
        z
          .array(
            z.object({ HostIp: z.literal('127.0.0.1'), HostPort: z.string() }),
          )
          .nullable(),
      ),
    }),
  }),
]);

async function docker(...args: string[]) {
  const { stdout } = await execute('docker', args, {
    timeout: 15_000,
    maxBuffer: 128 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

export async function evaluationEmulator() {
  // Start a fresh container from the local CI image. No existing evaluation
  // endpoint is discovered or reused, and a port collision fails at Docker.
  const id = await docker(
    'run',
    '--detach',
    '--pull',
    'never',
    '--publish',
    host + ':8080',
    '--publish',
    '127.0.0.1::4400',
    '--env',
    'GOOGLE_CLOUD_PROJECT=' + project,
    '--env',
    'EMULATOR_PERSIST=false',
    image,
  );
  expectContainerId(id);
  onTestFinished(async () => {
    await docker('rm', '--force', id);
  });

  const [container] = inspectSchema.parse(
    JSON.parse(await docker('inspect', id)),
  );
  if (
    container.Id !== id ||
    !container.Config.Env.includes('GOOGLE_CLOUD_PROJECT=' + project) ||
    !container.Config.Env.includes('EMULATOR_PERSIST=false') ||
    container.NetworkSettings.Ports['8080/tcp']?.[0]?.HostPort !== '8082'
  ) {
    throw new Error('Docker evaluation target identity did not verify');
  }
  const hubPort = container.NetworkSettings.Ports['4400/tcp']?.[0]?.HostPort;
  if (!hubPort || !/^\d{1,5}$/.test(hubPort)) {
    throw new Error('Docker evaluation Hub port did not verify');
  }
  const hubUrl = 'http://127.0.0.1:' + hubPort;
  const config = loadRuntimeConfig({
    JOBSCOUT_ENV: 'test',
    JOBSCOUT_PROVIDER_MODE: 'offline',
    GOOGLE_CLOUD_PROJECT: project,
    FIRESTORE_EMULATOR_HOST: host,
  });
  const localTarget = assertLocalEmulatorTarget(config);
  const readyBy = performance.now() + 30_000;
  for (;;) {
    try {
      const inventory = await fetch(hubUrl + '/emulators', {
        redirect: 'error',
        signal: AbortSignal.timeout(1_000),
      });
      if (!inventory.ok) {
        throw new Error('Hub is not ready');
      }
      z.looseObject({
        firestore: z.looseObject({ port: z.literal(8080) }),
      }).parse(await inventory.json());
      await probeEmulator(localTarget);
      const target: ScreeningTarget = {
        role: 'evaluation',
        config,
        datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
        store: {
          processId: String(container.State.Pid),
          volumeId: container.Id,
          hubUrl,
          continuity: 'current',
        },
      };
      vi.stubEnv('FIRESTORE_EMULATOR_HOST', host);
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', project);
      const db = createFirestore(config);
      onTestFinished(() => db.terminate());
      return { target, db };
    } catch (error) {
      if (performance.now() >= readyBy) {
        throw new Error(
          'Disposable evaluation Hub/Firestore verification failed',
          { cause: error },
        );
      }
      await delay(Math.min(250, Math.max(0, readyBy - performance.now())));
    }
  }
}

function expectContainerId(value: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error('Docker did not return a disposable container ID');
  }
}
