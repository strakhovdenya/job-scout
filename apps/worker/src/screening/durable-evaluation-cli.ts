import { runEvaluationCli } from './durable/cli.ts';

const cancellation = new AbortController();
let interrupted: number | undefined;
const stopInterrupt = () => {
  interrupted = 130;
  cancellation.abort();
};
const stopTerminate = () => {
  interrupted = 143;
  cancellation.abort();
};
process.once('SIGINT', stopInterrupt);
process.once('SIGTERM', stopTerminate);
try {
  const result = await runEvaluationCli(
    process.argv.slice(2),
    process.env,
    cancellation.signal,
  );
  const diagnostic =
    result.kind === 'completed'
      ? {
          status: result.kind,
          campaignId: result.trace.campaignId,
          ...result.trace.metrics,
        }
      : { status: result.kind, reason: result.reason };
  process.stdout.write(JSON.stringify(diagnostic) + '\n');
  process.exitCode =
    interrupted ??
    (result.kind === 'completed'
      ? Number(result.trace.metrics.incomplete > 0) * 2
      : 1);
} catch {
  process.stdout.write('{"status":"refused","reason":"evaluation_failed"}\n');
  process.exitCode = interrupted ?? 1;
} finally {
  process.removeListener('SIGINT', stopInterrupt);
  process.removeListener('SIGTERM', stopTerminate);
}
