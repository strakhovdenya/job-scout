import { rankingDecisionsVersion } from '@job-scout/core';
import { runEvaluationCli } from './durable/cli.ts';
import { aggregateDurableV3 } from './durable/trace.ts';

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
  if (result.kind === 'refused') {
    diagnostic = { status: result.kind, reason: result.reason };
  } else if (
    'schemaVersion' in result.trace &&
    (result.trace.schemaVersion === 'ranking-v1' ||
      result.trace.schemaVersion === rankingDecisionsVersion)
  ) {
    diagnostic = {
      status: result.kind,
      schemaVersion: result.trace.schemaVersion,
      ...result.trace.metrics,
    };
    code = result.trace.metrics.incomplete > 0 ? 2 : 0;
  } else if ('schemaVersion' in result.trace) {
    const metrics = aggregateDurableV3(result.trace);
    diagnostic = {
      status: result.kind,
      schemaVersion: result.trace.schemaVersion,
      campaignId: result.trace.manifest.campaignId,
      ...metrics,
    };
    code = metrics.incomplete > 0 ? 2 : 0;
  } else {
    diagnostic = {
      status: result.kind,
      campaignId: result.trace.campaignId,
      ...result.trace.metrics,
    };
    code = result.trace.metrics.incomplete > 0 ? 2 : 0;
  }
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
