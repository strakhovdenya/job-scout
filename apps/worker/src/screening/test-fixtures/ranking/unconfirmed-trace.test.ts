import { expect, it } from 'vitest';
import { scoreRankingEvaluationV1 } from '../../ranking-scoring.ts';
import { summarize, unconfirmedAttempt } from '../../ranking-trace.ts';

it('counts unresolved ranking authority without inventing a receipt, score or refund', () => {
  const caseId = 'synthetic-backend';
  const charge = {
    requests: 1,
    inputTokens: 7_000,
    completionTokens: 1_200,
    combinedTokens: 8_200,
  };
  const attempt = unconfirmedAttempt(
    {
      caseId,
      attemptId: 'unconfirmed-attempt',
      ordinal: 1,
      logicalCommandId: 'ranking-command',
      charge,
      request: {
        captureSha256: '1'.repeat(64),
        captureBytes: 6_098,
        bodySha256: '2'.repeat(64),
        bodyBytes: 6_239,
        descriptorSha256: '3'.repeat(64),
      },
    },
    null,
  );
  expect(attempt).toMatchObject({
    state: 'uncertain',
    receipt: null,
    observation: null,
  });
  expect(
    summarize([attempt], new Set([attempt.attemptId]), 0, 1),
  ).toMatchObject({
    observedStarts: 0,
    possibleStarts: 1,
    accepted: 0,
    conservative: charge,
  });

  const provenance = {
    schemaVersion: 'ranking-v1',
    campaignDigest: '4'.repeat(64),
    configurationDigest: '5'.repeat(64),
  };
  const outcome = scoreRankingEvaluationV1(
    {
      ...provenance,
      attempts: [attempt],
      cases: [
        {
          caseId,
          disposition: 'unranked',
          firstAttemptId: attempt.attemptId,
          acceptedAttemptId: null,
        },
      ],
    },
    {
      ...provenance,
      cases: [
        {
          caseId,
          stratum: 'worth_exploring',
          criticalLow: false,
          requirements: [],
        },
      ],
      pairs: [],
    },
    { ...provenance, observations: [] },
  );
  expect(outcome).toMatchObject({
    kind: 'scored',
    metrics: {
      finalCompleteness: { numerator: 0, denominator: 1 },
      physicalStructure: {
        denominator: 0,
        unproven: 1,
        conservative: { numerator: 0, denominator: 1 },
      },
      firstFalseLow: { conservative: { numerator: 1, denominator: 1 } },
    },
  });
});
