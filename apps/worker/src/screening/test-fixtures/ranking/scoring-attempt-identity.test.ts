import { expect, it } from 'vitest';
import { scoreRankingEvaluationV1 } from '../../ranking-scoring.ts';

it('refuses repeated physical attempt IDs instead of dropping adverse evidence', () => {
  const provenance = {
    schemaVersion: 'ranking-v1',
    campaignDigest: '4'.repeat(64),
    configurationDigest: '5'.repeat(64),
  };
  const completed = {
    caseId: 'ranked-case',
    attemptId: 'completed-attempt',
    responseSha256: '6'.repeat(64),
    receipt: {
      observedStart: true,
      delivery: 'responded',
      completion: 'evidenced',
      disposition: 'completed',
      terminal: 'verified',
    },
    observation: {
      expectedId: 'p1',
      attributable: true,
      rawScore: 80,
      disposition: 'valid',
      result: {
        id: 'p1',
        score: 80,
        reason: 'Supports the registered direction.',
      },
    },
  };
  const failedGeneration = {
    caseId: 'generation-case',
    attemptId: 'generation-attempt',
    responseSha256: null,
    receipt: {
      observedStart: true,
      delivery: 'responded',
      completion: 'evidenced',
      disposition: 'generation_failed',
      status: 400,
      code: 'json_validate_failed',
    },
    observation: null,
  };
  const transportFailure = {
    caseId: 'transport-case',
    attemptId: 'transport-attempt',
    responseSha256: null,
    receipt: {
      observedStart: true,
      delivery: 'possible',
      completion: 'unproven',
      disposition: 'transport_failure',
    },
    observation: null,
  };
  const attempts = [completed, failedGeneration, transportFailure];
  const cases = attempts.map(({ caseId, attemptId }) => ({
    caseId,
    firstAttemptId: attemptId,
    disposition: attemptId === completed.attemptId ? 'ranked' : 'failed',
    acceptedAttemptId: attemptId === completed.attemptId ? attemptId : null,
  }));
  const trace = { ...provenance, attempts, cases };
  const reference = {
    ...provenance,
    cases: cases.map(({ caseId }) => ({
      caseId,
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: [],
    })),
    pairs: [],
  };
  const adjudication = { ...provenance, observations: [] };

  expect(
    scoreRankingEvaluationV1(trace, reference, adjudication),
  ).toMatchObject({
    kind: 'scored',
    metrics: {
      physicalStructure: {
        numerator: 1,
        denominator: 2,
        disposition: 'failed',
        conservative: { numerator: 1, denominator: 3, pass: false },
      },
    },
  });

  const duplicateAttempt = {
    ...transportFailure,
    attemptId: failedGeneration.attemptId,
  };
  expect(
    scoreRankingEvaluationV1(
      {
        ...trace,
        attempts: [completed, failedGeneration, duplicateAttempt],
        cases: cases.map((entry) =>
          entry.caseId === duplicateAttempt.caseId
            ? { ...entry, firstAttemptId: duplicateAttempt.attemptId }
            : entry,
        ),
      },
      reference,
      adjudication,
    ),
  ).toEqual({ kind: 'refused' });
});
