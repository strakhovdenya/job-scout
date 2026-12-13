import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { scoreRankingEvaluationV1 } from './ranking-scoring.ts';

const campaignDigest = '1'.repeat(64);
const configurationDigest = '2'.repeat(64);
const provenance = {
  schemaVersion: 'ranking-v1',
  campaignDigest,
  configurationDigest,
};

function witness(caseId: string, attemptId: string) {
  return {
    caseId,
    attemptId,
    responseSha256: createHash('sha256')
      .update(caseId + ' ' + attemptId)
      .digest('hex'),
  };
}

function observed(
  caseId: string,
  attemptId: string,
  score: number | null,
  disposition:
    | 'valid'
    | 'invalid_response'
    | 'cleanup_failed'
    | 'refused'
    | 'unproven_completion'
    | 'generation_failed'
    | 'timeout'
    | 'transport_failure',
) {
  const completed =
    disposition === 'valid' ||
    disposition === 'invalid_response' ||
    disposition === 'cleanup_failed' ||
    disposition === 'generation_failed';
  const physicalDisposition =
    disposition === 'valid' || disposition === 'invalid_response'
      ? 'completed'
      : disposition;
  const delivery =
    disposition === 'timeout' || disposition === 'transport_failure'
      ? 'possible'
      : 'responded';
  const structural =
    disposition === 'valid' ||
    disposition === 'invalid_response' ||
    disposition === 'cleanup_failed';
  const reason = 'Synthetic interpretation.';
  const result = disposition === 'valid' ? { id: 'p1', score, reason } : null;
  const structure = disposition === 'cleanup_failed' ? 'valid' : disposition;
  const retainedReason = disposition === 'cleanup_failed' ? { reason } : {};
  return {
    ...witness(caseId, attemptId),
    receipt: {
      observedStart: true,
      delivery,
      completion: completed ? 'evidenced' : 'unproven',
      disposition: physicalDisposition,
      terminal: disposition === 'valid' ? 'verified' : 'unproven',
      ...(disposition === 'generation_failed'
        ? { status: 400, code: 'json_validate_failed' }
        : {}),
    },
    observation: structural
      ? {
          expectedId: 'p1',
          attributable: score !== null,
          rawScore: score,
          disposition: structure,
          ...retainedReason,
          result,
        }
      : null,
  };
}

const attempts = [
  observed('a', 'a-first', 40, 'cleanup_failed'),
  observed('a', 'a-final', 80, 'valid'),
  observed('b', 'b-only', 0, 'valid'),
  observed('c', 'c-first', null, 'transport_failure'),
  observed('c', 'c-final', 75, 'valid'),
  observed('d', 'd-only', 75, 'valid'),
  observed('f', 'f-only', null, 'refused'),
];
const cases = [
  {
    caseId: 'a',
    disposition: 'ranked',
    firstAttemptId: 'a-first',
    acceptedAttemptId: 'a-final',
  },
  {
    caseId: 'b',
    disposition: 'ranked',
    firstAttemptId: 'b-only',
    acceptedAttemptId: 'b-only',
  },
  {
    caseId: 'c',
    disposition: 'ranked',
    firstAttemptId: 'c-first',
    acceptedAttemptId: 'c-final',
  },
  {
    caseId: 'd',
    disposition: 'ranked',
    firstAttemptId: 'd-only',
    acceptedAttemptId: 'd-only',
  },
  {
    caseId: 'e',
    disposition: 'pending',
    firstAttemptId: null,
    acceptedAttemptId: null,
  },
  {
    caseId: 'f',
    disposition: 'refused',
    firstAttemptId: 'f-only',
    acceptedAttemptId: null,
  },
  {
    caseId: 'h',
    disposition: 'deferred',
    firstAttemptId: null,
    acceptedAttemptId: null,
  },
];
const reference = {
  ...provenance,
  cases: [
    {
      caseId: 'a',
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: ['api-tier'],
    },
    {
      caseId: 'b',
      stratum: 'worth_exploring',
      criticalLow: true,
      requirements: ['eligibility'],
    },
    {
      caseId: 'c',
      stratum: 'maybe',
      criticalLow: false,
      requirements: ['work-country'],
    },
    { caseId: 'd', stratum: 'skip', criticalLow: false, requirements: [] },
    {
      caseId: 'e',
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: ['language'],
    },
    {
      caseId: 'f',
      stratum: 'maybe',
      criticalLow: false,
      requirements: ['role-scope'],
    },
    { caseId: 'g', stratum: 'skip', criticalLow: false, requirements: [] },
    { caseId: 'h', stratum: 'maybe', criticalLow: false, requirements: [] },
  ],
  pairs: [
    { higher: 'a', lower: 'b', group: 'clear-versus-uncertain' },
    { higher: 'c', lower: 'd', group: 'reviewable-versus-lower' },
    { higher: 'b', lower: 'c', group: 'clear-versus-uncertain' },
    { higher: 'e', lower: 'd', group: 'reviewable-versus-lower' },
  ],
};

function review(caseId: string, attemptId: string, stage: 'first' | 'final') {
  return {
    ...witness(caseId, attemptId),
    stage,
    supportedReason: true,
    unsupportedExclusion: false,
    criticalViolation: false,
    requirements: [] as { id: string; supported: boolean }[],
  };
}

it('computes ranking qualification measures from independent witness-bound adjudication', () => {
  const adjudication = {
    ...provenance,
    observations: [
      {
        ...review('a', 'a-first', 'first'),
        supportedReason: false,
        requirements: [{ id: 'api-tier', supported: false }],
      },
      {
        ...review('a', 'a-final', 'final'),
        requirements: [{ id: 'api-tier', supported: true }],
      },
      {
        ...review('b', 'b-only', 'first'),
        unsupportedExclusion: true,
        criticalViolation: true,
        requirements: [{ id: 'eligibility', supported: true }],
      },
      {
        ...review('b', 'b-only', 'final'),
        requirements: [{ id: 'eligibility', supported: true }],
      },
      {
        ...review('c', 'c-final', 'final'),
        responseSha256: '9'.repeat(64),
        requirements: [{ id: 'work-country', supported: true }],
      },
      review('c', 'c-final', 'first'),
      review('d', 'd-only', 'final'),
      review('e', 'foreign-attempt', 'final'),
      review('g', 'not-dispatched', 'final'),
    ],
  };
  const trace = { ...provenance, cases, attempts };
  const lowRationales: unknown = expect.arrayContaining([
    expect.objectContaining({
      caseId: 'a',
      attemptId: 'a-first',
      stage: 'first',
      supported: false,
    }),
    expect.objectContaining({
      caseId: 'b',
      attemptId: 'b-only',
      stage: 'final',
      supported: true,
    }),
  ]);
  expect(
    scoreRankingEvaluationV1(trace, reference, adjudication),
  ).toMatchObject({
    kind: 'scored',
    metrics: {
      finalCompleteness: {
        numerator: 4,
        denominator: 8,
        ratio: 0.5,
        pass: false,
      },
      finalFalseLow: {
        numerator: 1,
        denominator: 6,
        ratio: 1 / 6,
        pass: false,
      },
      criticalLows: ['b'],
      highPriorityRecall: {
        numerator: 1,
        denominator: 3,
        ratio: 1 / 3,
        pass: false,
      },
      highPriorityPrecision: {
        numerator: 1,
        denominator: 3,
        ratio: 1 / 3,
        pass: false,
      },
      pairAgreement: {
        numerator: 1,
        denominator: 4,
        ratio: 0.25,
        pass: false,
        groups: {
          'clear-versus-uncertain': { numerator: 1, denominator: 2 },
          'reviewable-versus-lower': { numerator: 0, denominator: 2 },
        },
      },
      firstFalseLow: {
        raw: { numerator: 2, denominator: 4, ratio: 0.5 },
        conservative: { numerator: 4, denominator: 4, ratio: 1, pass: false },
        undispatched: ['e', 'h'],
      },
      technical: {
        first: { numerator: 1, denominator: 5, ratio: 0.2, pass: false },
        final: { numerator: 2, denominator: 5, ratio: 0.4, pass: false },
      },
      supportedFinalReasons: {
        numerator: 3,
        denominator: 8,
        ratio: 0.375,
        pass: false,
      },
      scoreDistribution: { low: 1, middle: 0, high: 3 },
      strata: {
        worth_exploring: { low: 1, middle: 0, high: 1, pending: 1 },
        maybe: { low: 0, middle: 0, high: 1, refused: 1, deferred: 1 },
        skip: { low: 0, middle: 0, high: 1, missing: 1 },
      },
      physicalStructure: {
        numerator: 5,
        denominator: 5,
        ratio: 1,
        disposition: 'inconclusive',
        conservative: { numerator: 5, denominator: 6 },
        refused: 1,
        unproven: 0,
        transportFailure: 1,
      },
      attempts: {
        physical: 7,
        retries: 2,
        attributableScores: 5,
        validated: 5,
        acceptedCases: 4,
      },
      criticalViolations: [
        expect.objectContaining({
          caseId: 'b',
          attemptId: 'b-only',
          stage: 'first',
        }),
      ],
      unsupportedExclusions: [
        expect.objectContaining({
          caseId: 'b',
          attemptId: 'b-only',
          stage: 'first',
        }),
      ],
      lowRationales,
    },
  });
  const duplicate = {
    ...adjudication,
    observations: [
      ...adjudication.observations,
      review('d', 'd-only', 'final'),
    ],
  };
  expect(scoreRankingEvaluationV1(trace, reference, duplicate)).toMatchObject({
    kind: 'scored',
    metrics: { supportedFinalReasons: { numerator: 2, denominator: 8 } },
  });
  expect(
    scoreRankingEvaluationV1(trace, reference, {
      ...adjudication,
      campaignDigest: '3'.repeat(64),
    }),
  ).toMatchObject({
    kind: 'refused',
  });
});

it('makes a nominal structure pass inconclusive when completion is unresolved', () => {
  const trace = {
    ...provenance,
    cases: [
      {
        caseId: 'a',
        disposition: 'ranked',
        firstAttemptId: 'a',
        acceptedAttemptId: 'a',
      },
      {
        caseId: 'b',
        disposition: 'failed',
        firstAttemptId: 'b',
        acceptedAttemptId: null,
      },
      {
        caseId: 'c',
        disposition: 'failed',
        firstAttemptId: 'c',
        acceptedAttemptId: null,
      },
      {
        caseId: 'd',
        disposition: 'failed',
        firstAttemptId: 'd',
        acceptedAttemptId: null,
      },
    ],
    attempts: [
      observed('a', 'a', 50, 'valid'),
      observed('b', 'b', null, 'unproven_completion'),
      observed('c', 'c', null, 'timeout'),
      observed('d', 'd', null, 'transport_failure'),
    ],
  };
  const design = {
    ...provenance,
    cases: trace.cases.map(({ caseId }) => ({
      caseId,
      stratum: 'maybe',
      criticalLow: false,
      requirements: [],
    })),
    pairs: [],
  };
  const noReviews = { ...provenance, observations: [] };
  expect(scoreRankingEvaluationV1(trace, design, noReviews)).toMatchObject({
    kind: 'scored',
    metrics: {
      physicalStructure: {
        numerator: 1,
        denominator: 1,
        ratio: 1,
        disposition: 'inconclusive',
        conservative: { numerator: 1, denominator: 4, ratio: 0.25 },
        unproven: 1,
        timeout: 1,
        transportFailure: 1,
      },
      scoreDistribution: { low: 0, middle: 1, high: 0 },
      highPriorityPrecision: {
        numerator: 0,
        denominator: 0,
        ratio: null,
        pass: false,
      },
      pairAgreement: { numerator: 0, denominator: 0, ratio: null, pass: false },
    },
  });
  const evidencedFailure = {
    ...trace,
    attempts: trace.attempts.map((attempt) =>
      attempt.caseId === 'b'
        ? observed('b', 'b', null, 'generation_failed')
        : attempt,
    ),
  };
  expect(
    scoreRankingEvaluationV1(evidencedFailure, design, noReviews),
  ).toMatchObject({
    kind: 'scored',
    metrics: {
      physicalStructure: {
        numerator: 1,
        denominator: 2,
        ratio: 0.5,
        disposition: 'failed',
      },
    },
  });
});
