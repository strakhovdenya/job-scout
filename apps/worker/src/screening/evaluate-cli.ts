import type { Problem } from '@job-scout/core';

const startedAt = performance.now();
const finalizationDeadlineMs = startedAt + 150_000;
const executionDeadlineMs = finalizationDeadlineMs - 250;
const signalController = new AbortController();
let signalExit: 130 | 143 | undefined;

function requestStop(code: 130 | 143): void {
  signalExit ??= code;
  signalController.abort();
}

const onInterrupt = () => {
  requestStop(130);
};
const onTerminate = () => {
  requestStop(143);
};
process.on('SIGINT', onInterrupt);
process.on('SIGTERM', onTerminate);

function emit(stream: NodeJS.WriteStream, value: string): Promise<boolean> {
  return new Promise((resolve) => {
    const remaining = finalizationDeadlineMs - performance.now();
    if (remaining <= 0) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      resolve(false);
    }, remaining);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    stream.once('error', () => {
      finish(false);
    });
    try {
      stream.write(value + '\n', (error) => {
        finish(!error);
      });
    } catch {
      finish(false);
    }
  });
}

async function startupFailure(problem: Problem): Promise<1> {
  await emit(
    process.stdout,
    JSON.stringify({ code: problem.code, field: problem.field }),
  );
  return 1;
}

function environmentIsOffline(): boolean {
  const {
    JOBSCOUT_ENV,
    JOBSCOUT_PROVIDER_MODE,
    JOBSCOUT_SCREENING_MODEL,
    NODE_ENV,
  } = process.env;
  return (
    (JOBSCOUT_ENV === undefined ||
      JOBSCOUT_ENV === 'local' ||
      JOBSCOUT_ENV === 'test') &&
    (JOBSCOUT_PROVIDER_MODE === undefined ||
      JOBSCOUT_PROVIDER_MODE === 'offline') &&
    JOBSCOUT_SCREENING_MODEL === undefined &&
    NODE_ENV !== 'production'
  );
}

function isolateEnvironment(): void {
  for (const key of Object.keys(process.env)) {
    if (
      process.platform !== 'win32' ||
      !/^(?:SystemRoot|WINDIR)$/iu.test(key)
    ) {
      Reflect.deleteProperty(process.env, key);
    }
  }
}

async function main(): Promise<0 | 1 | 2> {
  const args = process.argv.slice(2);
  const cohort = args[1];
  if (
    args.length !== 2 ||
    args[0] !== '--cohort' ||
    (cohort !== 'held-out' && cohort !== 'tuning' && cohort !== 'scope')
  ) {
    return startupFailure({ code: 'invalid_arguments', field: 'arguments' });
  }
  if (!environmentIsOffline()) {
    return startupFailure({
      code: 'invalid_environment',
      field: 'environment',
    });
  }
  isolateEnvironment();

  const { loadScreeningCatalog } = await import('./evaluate-catalog.ts');
  const time = {
    signal: signalController.signal,
    monotonicNow: () => performance.now(),
    executionDeadlineMs,
    finalizationDeadlineMs,
  };
  let catalog;
  try {
    catalog = await loadScreeningCatalog(cohort, time);
  } catch {
    return startupFailure({ code: 'invalid_catalog', field: 'catalog' });
  }
  const { disableOfflineScreeningSdkLogs } = await import('@job-scout/agent');
  disableOfflineScreeningSdkLogs();
  const {
    executeScreeningEvaluation,
    offlineEvaluationReportSchema,
    scoreScreeningEvaluation,
  } = await import('./evaluate.ts');
  const { canonicalIngestionJson } = await import('@job-scout/core');
  const { profile, inputs, scripts, labels, adjudication } = catalog;
  const run = await executeScreeningEvaluation(profile, inputs, scripts, time);
  if (run.kind === 'unresolved') {
    return startupFailure(run.problem);
  }
  const scored = scoreScreeningEvaluation(run.value, labels, adjudication);
  if (scored.kind === 'unresolved') {
    return startupFailure(scored.problem);
  }
  const report = offlineEvaluationReportSchema.safeParse(scored.value);
  if (!report.success) {
    return startupFailure({ code: 'invalid_catalog', field: 'evaluation' });
  }
  const line = canonicalIngestionJson(report.data);
  if (
    Buffer.byteLength(line) + 1 > 16 * 1024 ||
    !(await emit(process.stdout, line))
  ) {
    await emit(
      process.stderr,
      '{"code":"command_budget","field":"evaluation"}',
    );
    return 1;
  }
  return report.data.complete ? 0 : 2;
}

try {
  process.exitCode = await main();
} catch {
  await emit(process.stderr, '{"code":"command_budget","field":"evaluation"}');
  process.exitCode = 1;
} finally {
  process.exitCode = signalExit ?? process.exitCode;
  process.off('SIGINT', onInterrupt);
  process.off('SIGTERM', onTerminate);
}
