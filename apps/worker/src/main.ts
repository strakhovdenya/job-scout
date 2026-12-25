import {
  checkFirestoreConnectivity,
  createFirestore,
} from '@job-scout/firestore';
import { createJsonLogger } from './logger.ts';
import { runWorker } from './worker.ts';

const logger = createJsonLogger(
  (line) => process.stdout.write(`${line}\n`),
  undefined,
  {
    service: 'worker',
  },
);

const shutdownController = new AbortController();

// Node.js running as PID 1 in a container ignores SIGTERM unless a handler is registered.
// Cloud Run sends SIGTERM before SIGKILL; abort the active controller with 143 so in-flight
// work can release screeningJobLocks, terminate Firestore cleanly, and exit with status 143.
process.once('SIGTERM', () => {
  logger.log(
    'WARNING',
    'Worker received SIGTERM; initiating graceful shutdown.',
  );
  shutdownController.abort(143);
});

process.exitCode = await runWorker({
  env: process.env,
  logger,
  signal: shutdownController.signal,
  checkDatabase: async (config) => {
    const db = createFirestore(config);
    try {
      await checkFirestoreConnectivity(db);
    } finally {
      await db.terminate();
    }
  },
});
