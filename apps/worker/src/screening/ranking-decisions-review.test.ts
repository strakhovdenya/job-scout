import { expect, it } from 'vitest';
import { scoreRankingDecisionsEvaluationV1 } from './ranking-scoring.ts';
import {
  caseId,
  sha,
  version,
} from './test-fixtures/ranking-decisions/campaign.ts';

const provenance = {
  schemaVersion: version,
  campaignDigest: sha('synthetic review campaign'),
  configurationDigest: sha('synthetic review configuration'),
};
const attemptId = 'synthetic-invalid-priority';
const responseSha256 = sha(
  'synthetic invalid priority with factual assertions',
);
const attempt = {
  caseId,
  attemptId,
  responseSha256,
  receipt: {
    delivery: 'responded',
    observedStart: true,
    completion: 'evidenced',
    disposition: 'completed',
    envelope: 'attributable',
    receiptDigest: responseSha256,
  },
  observation: {
    expectedId: 'p1',
    attributable: false,
    rawScore: null,
    disposition: 'invalid_response',
    result: null,
  },
};
const reference = {
  ...provenance,
  cases: [
    {
      caseId,
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: ['experience'],
    },
  ],
  pairs: [],
};
const review = {
  caseId,
  attemptId,
  responseSha256,
  stage: 'first',
  supportedReason: true,
  criticalViolation: true,
  unsupportedExclusion: true,
  requirements: [{ id: 'experience', supported: true }],
};

function score(observations: unknown[], attempts: unknown[] = [attempt]) {
  return scoreRankingDecisionsEvaluationV1(
    {
      ...provenance,
      cases: [
        {
          caseId,
          disposition: 'failed',
          firstAttemptId: attemptId,
          acceptedAttemptId: null,
        },
      ],
      attempts,
    },
    reference,
    { ...provenance, observations },
  );
}

it('keeps independently verified adverse facts from an invalid priority response without positive credit', () => {
  expect(score([review])).toMatchObject({
    kind: 'scored',
    metrics: {
      criticalViolations: [review],
      unsupportedExclusions: [review],
      technical: { first: { numerator: 0, denominator: 1 } },
      supportedFinalReasons: { numerator: 0 },
      attempts: { attributableScores: 0, acceptedCases: 0 },
    },
  });
});

it('requires a unique matching review and a physically attributable response', () => {
  for (const result of [
    score([]),
    score([{ ...review, responseSha256: sha('foreign response') }]),
    score([review, review]),
    score([review], [attempt, attempt]),
    score(
      [review],
      [{ ...attempt, receipt: { ...attempt.receipt, envelope: 'unsafe' } }],
    ),
    score(
      [review],
      [
        {
          ...attempt,
          receipt: {
            ...attempt.receipt,
            receiptDigest: sha('foreign receipt'),
          },
        },
      ],
    ),
  ]) {
    expect(result).toMatchObject({
      kind: 'scored',
      metrics: {
        criticalViolations: [],
        unsupportedExclusions: [],
        technical: { first: { numerator: 0 } },
      },
    });
  }
});
