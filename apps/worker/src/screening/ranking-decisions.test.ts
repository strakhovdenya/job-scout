import { X509Certificate } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import * as evaluation from './durable-evaluation.ts';
import { invoke } from './test-fixtures/ranking/evaluation.ts';
import {
  campaign,
  rank,
  sha,
  utc,
  version,
} from './test-fixtures/ranking-decisions/campaign.ts';
import tls from './test-fixtures/ranking-decisions/synthetic-tls.json' with { type: 'json' };

const provenance = {
  schemaVersion: version,
  campaignDigest: sha('synthetic campaign identity'),
  configurationDigest: sha('synthetic exact route'),
};

function observed(
  caseId: string,
  suffix: string,
  rawScore: number | null,
  kind: 'valid' | 'invalid_response' | 'transport_failure',
) {
  const attemptId = caseId + '-' + suffix;
  const completed = kind !== 'transport_failure';
  const result =
    kind === 'valid' && rawScore !== null
      ? { ...rank, rawScore, priority: 20 * rawScore }
      : null;
  return {
    caseId,
    attemptId,
    responseSha256: completed ? sha(attemptId) : null,
    receipt: {
      observedStart: completed,
      delivery: completed ? 'responded' : 'possible',
      completion: completed ? 'evidenced' : 'unproven',
      disposition: completed ? 'completed' : kind,
      terminal: completed ? 'verified' : 'unproven',
    },
    observation: completed
      ? {
          expectedId: 'p1',
          attributable: rawScore !== null,
          rawScore,
          disposition: kind,
          result,
        }
      : null,
  };
}

function review(
  attempt: ReturnType<typeof observed>,
  stage: 'first' | 'final',
) {
  return {
    caseId: attempt.caseId,
    attemptId: attempt.attemptId,
    responseSha256: attempt.responseSha256,
    stage,
    supportedReason: true,
    criticalViolation: false,
    unsupportedExclusion: false,
    requirements: [{ id: 'api-tier', supported: true }],
  };
}

const first = observed('recovered', 'first', 2.499, 'invalid_response');
const final = observed('recovered', 'final', 3.75, 'valid');
const middle = observed('middle', 'only', 3.74609375, 'valid');
const unresolved = observed('unresolved', 'first', null, 'transport_failure');
const critical = observed('critical', 'only', 0, 'valid');
const falseHigh = observed('lower-priority', 'only', 4, 'valid');
const trace = {
  ...provenance,
  cases: [
    {
      caseId: 'recovered',
      disposition: 'ranked',
      firstAttemptId: first.attemptId,
      acceptedAttemptId: final.attemptId,
    },
    {
      caseId: 'middle',
      disposition: 'ranked',
      firstAttemptId: middle.attemptId,
      acceptedAttemptId: middle.attemptId,
    },
    {
      caseId: 'unresolved',
      disposition: 'failed',
      firstAttemptId: unresolved.attemptId,
      acceptedAttemptId: null,
    },
    {
      caseId: 'critical',
      disposition: 'ranked',
      firstAttemptId: critical.attemptId,
      acceptedAttemptId: critical.attemptId,
    },
    {
      caseId: 'untouched',
      disposition: 'deferred',
      firstAttemptId: null,
      acceptedAttemptId: null,
    },
    {
      caseId: falseHigh.caseId,
      disposition: 'ranked',
      firstAttemptId: falseHigh.attemptId,
      acceptedAttemptId: falseHigh.attemptId,
    },
  ],
  attempts: [first, final, middle, unresolved, critical, falseHigh],
};
const reference = {
  ...provenance,
  cases: [
    {
      caseId: 'recovered',
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: ['api-tier'],
    },
    {
      caseId: 'middle',
      stratum: 'worth_exploring',
      criticalLow: false,
      requirements: ['api-tier'],
    },
    {
      caseId: 'unresolved',
      stratum: 'maybe',
      criticalLow: false,
      requirements: ['api-tier'],
    },
    {
      caseId: 'critical',
      stratum: 'worth_exploring',
      criticalLow: true,
      requirements: ['api-tier'],
    },
    {
      caseId: 'untouched',
      stratum: 'maybe',
      criticalLow: false,
      requirements: [],
    },
    {
      caseId: falseHigh.caseId,
      stratum: 'skip',
      criticalLow: false,
      requirements: [],
    },
  ],
  pairs: [
    { higher: 'recovered', lower: 'middle', group: 'clear-versus-uncertain' },
    {
      higher: 'unresolved',
      lower: 'critical',
      group: 'reviewable-versus-lower',
    },
  ],
};
const adjudication = {
  ...provenance,
  observations: [
    {
      ...review(first, 'first'),
      supportedReason: false,
      requirements: [{ id: 'api-tier', supported: false }],
    },
    review(final, 'final'),
    {
      ...review(middle, 'final'),
      responseSha256: sha('foreign reply for the right case and attempt'),
    },
    {
      ...review(critical, 'first'),
      supportedReason: false,
      criticalViolation: true,
      unsupportedExclusion: true,
    },
  ],
};

function score(run: unknown, design: unknown, reviews: unknown) {
  const scorer: unknown = Reflect.get(
    evaluation,
    'scoreRankingDecisionsEvaluationV1',
  );
  if (typeof scorer !== 'function') {
    throw new Error('Pending Worker export scoreRankingDecisionsEvaluationV1');
  }
  const result: unknown = Reflect.apply(scorer, undefined, [
    run,
    design,
    reviews,
  ]);
  return result;
}

it('separates Gemini execution admission from independent scoring', async () => {
  const { command, capability, inputs, profile } = campaign(
    'synthetic-admission',
  );
  const resolve = vi.fn(() =>
    Promise.reject(new Error('Refused commands cannot resolve hosts')),
  );
  const loadCredential = vi.fn(() =>
    Promise.reject(new Error('Refused commands cannot load a credential')),
  );
  const verifyTarget = vi.fn(() => Promise.resolve(null));
  const observeStart = vi.fn();
  const effects = {
    signal: new AbortController().signal,
    now: () => 0,
    utcNow: () => utc,
    verifyTarget,
    verifyApplicability: () => Promise.resolve(true),
    verifyCapability: () => Promise.resolve(capability),
    readInputs: () => Promise.resolve({ inputs, profile }),
    offlineTransport: {
      port: 1,
      ca: new X509Certificate(
        Buffer.from(tls.syntheticCaDer, 'base64'),
      ).toString(),
      resolve,
      observeStart,
    },
    loadCredential,
    wait: () =>
      Promise.reject(new Error('Refused commands cannot wait to resend')),
  };
  for (const [subject, granted] of [
    [{ ...command, target: 'local' }, capability],
    [
      { ...command, manifest: { ...command.manifest, cohort: 'held-out' } },
      capability,
    ],
    [
      {
        ...command,
        manifest: {
          ...command.manifest,
          pins: { ...command.manifest.pins, verifier: 'foreign-policy' },
        },
      },
      capability,
    ],
    [command, { ...capability, mode: 'live_integration' }],
    [command, { ...capability, campaignDigest: sha('different manifest') }],
    [command, { ...capability, freeOnly: false }],
    [command, { ...capability, expiresAtMs: utc }],
  ] as const) {
    expect(
      await invoke(subject, {
        ...effects,
        verifyCapability: () => Promise.resolve(granted),
      }),
    ).toMatchObject({ kind: 'refused' });
  }
  expect(verifyTarget).not.toHaveBeenCalled();
  expect(await invoke(command, effects)).toMatchObject({ kind: 'refused' });
  expect(resolve).not.toHaveBeenCalled();
  expect(loadCredential).not.toHaveBeenCalled();
  expect(observeStart).not.toHaveBeenCalled();
  expect.soft(verifyTarget).toHaveBeenCalledTimes(1);

  expect(score(trace, reference, adjudication)).toMatchObject({
    kind: 'scored',
    metrics: {
      finalCompleteness: { numerator: 4, denominator: 6 },
      finalFalseLow: { numerator: 1, denominator: 5 },
      criticalLows: ['critical'],
      highPriorityRecall: { numerator: 1, denominator: 3 },
      highPriorityPrecision: { numerator: 1, denominator: 2 },
      pairAgreement: { numerator: 1, denominator: 2 },
      firstFalseLow: {
        raw: { numerator: 2, denominator: 4 },
        conservative: { numerator: 3, denominator: 4 },
        undispatched: ['untouched'],
      },
      technical: {
        first: { numerator: 1, denominator: 4 },
        final: { numerator: 1, denominator: 4 },
      },
      supportedFinalReasons: { numerator: 1, denominator: 6 },
      scoreDistribution: { low: 1, middle: 1, high: 2 },
      physicalStructure: {
        numerator: 4,
        denominator: 5,
        conservative: { numerator: 4, denominator: 6 },
      },
      attempts: {
        physical: 6,
        retries: 1,
        attributableScores: 5,
        validated: 4,
        acceptedCases: 4,
      },
      criticalViolations: [
        { caseId: 'critical', attemptId: critical.attemptId, stage: 'first' },
      ],
      unsupportedExclusions: [
        { caseId: 'critical', attemptId: critical.attemptId, stage: 'first' },
      ],
    },
  });
});

it('gives duplicate or foreign decision evidence no credit', () => {
  const foreign = {
    ...middle,
    caseId: 'foreign',
    attemptId: 'foreign-attempt',
  };
  const doubled = { ...trace, attempts: [...trace.attempts, final, foreign] };
  expect(score(doubled, reference, adjudication)).toMatchObject({
    kind: 'scored',
    metrics: {
      finalCompleteness: { numerator: 3, denominator: 6 },
      attempts: { physical: 5, acceptedCases: 3 },
    },
  });
  const reviews = {
    ...adjudication,
    observations: [...adjudication.observations, review(final, 'final')],
  };
  expect(score(trace, reference, reviews)).toMatchObject({
    kind: 'scored',
    metrics: { supportedFinalReasons: { numerator: 0, denominator: 6 } },
  });
  expect(
    score(
      trace,
      { ...reference, configurationDigest: sha('foreign config') },
      adjudication,
    ),
  ).toMatchObject({ kind: 'refused' });
});

it('makes a nominal structure pass inconclusive when a possible POST does not resolve', () => {
  const cases = trace.cases.filter(
    ({ caseId }) => caseId === 'middle' || caseId === 'unresolved',
  );
  const inputs = reference.cases.filter(
    ({ caseId }) => caseId === 'middle' || caseId === 'unresolved',
  );
  expect(
    score(
      { ...provenance, cases, attempts: [middle, unresolved] },
      { ...provenance, cases: inputs, pairs: [] },
      { ...provenance, observations: [] },
    ),
  ).toMatchObject({
    kind: 'scored',
    metrics: {
      physicalStructure: {
        numerator: 1,
        denominator: 1,
        disposition: 'inconclusive',
        conservative: { numerator: 1, denominator: 2 },
      },
      highPriorityPrecision: {
        numerator: 0,
        denominator: 0,
        ratio: null,
        pass: false,
      },
      supportedFinalReasons: { numerator: 0, denominator: 2 },
    },
  });
});
