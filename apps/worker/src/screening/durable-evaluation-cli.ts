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

let code = 1;
let diagnostic: object;
try {
  const result = await runEvaluationCli(
    process.argv.slice(2),
    process.env,
    cancellation.signal,
  );
  diagnostic =
    result.kind === 'completed'
      ? {
          status: result.kind,
          campaignId: result.trace.campaignId,
          ...result.trace.metrics,
        }
      : { status: result.kind, reason: result.reason };
  code =
    result.kind === 'completed'
      ? Number(result.trace.metrics.incomplete > 0) * 2
      : 1;
} catch {
  diagnostic = { status: 'refused', reason: 'evaluation_failed' };
} finally {
  process.removeListener('SIGINT', stopInterrupt);
  process.removeListener('SIGTERM', stopTerminate);
}
const output = Promise.withResolvers<boolean>();
const timer = setTimeout(() => {
  output.resolve(false);
}, 250);
process.stdout.once('error', () => {
  output.resolve(false);
});
process.stdout.write(JSON.stringify(diagnostic) + '\n', (error) => {
  output.resolve(!error);
});
const flushed = await output.promise;
clearTimeout(timer);
// The command has fenced or stopped observing outstanding SDK work.
process.exit(interrupted ?? (flushed ? code : 1));
