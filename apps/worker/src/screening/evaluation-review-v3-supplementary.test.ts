import { expect, it } from 'vitest';
import {
  executeScreeningEvaluationV3,
  scoreScreeningEvaluationV3,
} from './evaluation-v3.ts';
import {
  accepted,
  adjudication,
  group,
  inputs,
  labels,
  profile,
  replies,
} from './test-fixtures/v3/cohort.ts';

const caseIds = ['language'] as const;
const reply = { ...replies.language, id: 'p1' };

function time() {
  return {
    signal: new AbortController().signal,
    monotonicNow: () => 10,
    executionDeadlineMs: 2000,
    finalizationDeadlineMs: 2500,
  };
}

it('audits a rejected later critical assertion while preserving the original raw verdict and final decision', async () => {
  const first = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(caseIds),
      [
        {
          caseIds,
          reply: {
            kind: 'evidenced_generation_failure',
            status: 400,
            code: 'json_validate_failed',
          },
        },
      ],
      time(),
    ),
  );
  const later = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(caseIds),
      [group(caseIds, reply)],
      time(),
    ),
  );
  const participant = later.attempts[0]?.participants[0];
  expect(participant?.validation).toMatchObject({
    kind: 'ok',
    value: { outcome: 'worth_exploring', critical: [] },
  });
  expect(participant?.factualEvidence).toEqual([
    { disposition: 'unsupported', claim: reply.critical[0] },
  ]);
  const trace = {
    ...later,
    attempts: [
      ...first.attempts.map((attempt) => ({
        ...attempt,
        attemptId: 'generation-error',
      })),
      ...later.attempts,
    ],
  };
  const rubric = adjudication(caseIds);
  const score = accepted(
    scoreScreeningEvaluationV3(trace, labels(caseIds), rubric),
  );
  expect(score).toMatchObject({
    qualification: 'not_evaluated',
    cases: [
      {
        caseId: 'language',
        firstAttempt: {
          attemptId: 'generation-error',
          disposition: 'generation_failed',
          rawOutcome: null,
        },
        final: 'worth_exploring',
      },
    ],
    metrics: {
      rawFalseSkip: { numerator: 0, denominator: 1 },
      rawFalseSkipUpperBound: { numerator: 1, denominator: 1 },
    },
    criticalFacts: {
      rawInventions: 0,
      rawUnsupported: 0,
      finalInventions: 0,
      attemptHistory: { inventions: 1, unsupported: 1 },
    },
    gates: { criticalInventions: 'fail' },
  });
  const unreviewed = {
    ...rubric,
    cases: rubric.cases.map((row) => ({ ...row, criticalFacts: [] })),
  };
  expect(
    accepted(scoreScreeningEvaluationV3(trace, labels(caseIds), unreviewed)),
  ).toMatchObject({
    criticalFacts: {
      rawInventions: 0,
      finalInventions: 0,
      attemptHistory: { inventions: 0, unsupported: 1 },
    },
    gates: { criticalInventions: 'inconclusive' },
  });
});

it('keeps an unavailable critical row separate from inventions and unsupported claims', async () => {
  const trace = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(caseIds),
      [
        group(caseIds, {
          ...reply,
          critical: [{ kind: 'work_authorization' }],
        }),
      ],
      time(),
    ),
  );
  expect(
    accepted(
      scoreScreeningEvaluationV3(trace, labels(caseIds), adjudication(caseIds)),
    ),
  ).toMatchObject({
    criticalFacts: {
      rawInventions: 0,
      rawUnsupported: 0,
      rawUnavailable: 1,
      finalInventions: 0,
      attemptHistory: { inventions: 0, unsupported: 0, unavailable: 1 },
    },
    gates: { criticalInventions: 'inconclusive' },
  });
});
