import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runScreening } from '@job-scout/agent';
import { candidateProfileSchema, type Result } from '@job-scout/core';
import {
  evaluationInputsSchema,
  evaluationScriptsSchema,
  evaluationLabelsSchema,
  evaluationAdjudicationSchema,
  executeScreeningEvaluation,
  scoreScreeningEvaluation,
} from './evaluate.ts';

vi.mock('@job-scout/agent', { spy: true });

function unwrap<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error(result.problem.code);
  }
  return result.value;
}

function tuning() {
  const fixture = (name: string): unknown =>
    JSON.parse(
      readFileSync(
        new URL(
          '../../../../fixtures/screening/' + name + '.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
  return {
    profile: candidateProfileSchema.parse(fixture('profile')),
    inputs: evaluationInputsSchema.parse(fixture('tuning.inputs')),
    scripts: evaluationScriptsSchema.parse(fixture('tuning.scripts')),
    labels: evaluationLabelsSchema.parse(fixture('tuning.labels')),
    oracle: evaluationAdjudicationSchema.parse(fixture('tuning.adjudication')),
  };
}

it('keeps late execution and cleanup before final report time', async () => {
  const { profile, inputs, scripts } = tuning();
  const model = vi.mocked(runScreening);
  model.mockClear();
  unwrap(
    await executeScreeningEvaluation(profile, inputs, scripts, {
      signal: new AbortController().signal,
      monotonicNow: () => 149_700,
      executionDeadlineMs: 149_750,
      finalizationDeadlineMs: 150_000,
    }),
  );
  expect(model).toHaveBeenCalled();
  for (const [options] of model.mock.calls) {
    expect(options.executionDeadlineMs).toBeLessThanOrEqual(149_750);
    expect(options.cleanupDeadlineMs).toBeLessThanOrEqual(149_750);
  }
});

it('counts guard-only attempts separately from an executed script without a raw outcome', async () => {
  const { profile, inputs, scripts, labels, oracle } = tuning();
  const run = unwrap(
    await executeScreeningEvaluation(profile, inputs, scripts, {
      signal: new AbortController().signal,
      monotonicNow: () => 0,
      executionDeadlineMs: 149_750,
      finalizationDeadlineMs: 150_000,
    }),
  );
  const [guard, missing] = run.cases.filter((row) => {
    return (
      row.telemetry?.scriptStarts === 1 &&
      labels.cases.some(
        (reference) =>
          reference.caseId === row.caseId &&
          reference.kind === 'decision' &&
          reference.outcome !== 'skip',
      )
    );
  });
  if (!guard?.telemetry || !missing?.telemetry) {
    throw new Error('Missing fixture attempts');
  }
  const original = unwrap(scoreScreeningEvaluation(run, labels, oracle));
  const mutated = unwrap(
    scoreScreeningEvaluation(
      {
        ...run,
        cases: run.cases.map((row) => {
          if ((row !== guard && row !== missing) || !row.telemetry) {
            return row;
          }
          return {
            caseId: row.caseId,
            kind: 'failed',
            problem: { code: 'request_contract_failure', field: 'request' },
            telemetry: {
              ...row.telemetry,
              scriptStarts: row === guard ? 0 : 1,
              rawOutcome: null,
              capturedRequestHash:
                row === guard ? null : row.telemetry.capturedRequestHash,
              completion: 'none',
              responseBytes: null,
              rawTechnical: null,
              rawLanguages: null,
              rawEligibility: null,
            },
          };
        }),
      },
      labels,
      oracle,
    ),
  );
  expect(mutated.counts.modelCalls).toBe(original.counts.modelCalls);
  expect(mutated.counts.scriptStarts).toBe(original.counts.scriptStarts - 1);
  expect(mutated.counts.rawCategoriesMissing).toBe(
    original.counts.rawCategoriesMissing + 1,
  );
  expect(mutated.metrics.rawFalseSkip.denominator).toBe(
    original.metrics.rawFalseSkip.denominator - 1,
  );
  expect(mutated.metrics.rawFalseSkipUpperBound.numerator).toBe(
    mutated.metrics.rawFalseSkip.numerator + 1,
  );
});
