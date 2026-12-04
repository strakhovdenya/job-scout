import { prepareScreeningBasis } from '@job-scout/core';
import { expect, it } from 'vitest';
import type { Ratio } from './evaluation-result-contracts.ts';
import {
  executeScreeningEvaluationV3,
  scoreScreeningEvaluationV3,
  type EvaluationAttemptV3,
  type EvaluationGroupV3,
  type EvaluationTraceV3,
} from './evaluation-v3.ts';
import {
  accepted,
  adjudication,
  group,
  inputs,
  labels,
  profile,
  replies,
  supported,
} from './test-fixtures/v3/cohort.ts';

function time() {
  return {
    signal: new AbortController().signal,
    monotonicNow: () => 10,
    executionDeadlineMs: 2000,
    finalizationDeadlineMs: 2500,
  };
}

function ratio(numerator: number, denominator: number): Ratio {
  return {
    numerator,
    denominator,
    value: denominator ? numerator / denominator : null,
  };
}

function score(
  trace: EvaluationTraceV3,
  caseIds: Parameters<typeof labels>[0],
) {
  return accepted(
    scoreScreeningEvaluationV3(trace, labels(caseIds), adjudication(caseIds)),
  );
}

it('scores attempt completeness and item acceptance independently', async () => {
  const caseIds = [
    'api',
    'missing',
    'countries',
    'language',
    'records',
    'services',
    'refusal',
    'deadline',
    'transport',
    'status',
    'deferred',
  ] as const;
  const groups = [
    group(['api', 'missing'], supported),
    group(['countries', 'language'], replies.language, replies.countries),
    group(
      ['records', 'services'],
      {
        ...replies.records,
        id: 'p1',
        links: [{ ...replies.records.links[0], relation: 'invented' }],
      },
      { ...replies.services, id: 'p2' },
    ),
    { caseIds: ['refusal'], reply: { kind: 'refused' } },
    { caseIds: ['deadline'], reply: { kind: 'timeout' } },
    { caseIds: ['transport'], reply: { kind: 'transport_failure' } },
    { caseIds: ['status'], reply: { kind: 'status_only', status: 400 } },
  ] satisfies EvaluationGroupV3[];
  const trace = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(caseIds),
      groups,
      time(),
    ),
  );
  expect(trace).toMatchObject({ schemaVersion: 3, mode: 'offline_scripted' });
  expect(trace.attempts).toHaveLength(7);
  expect(trace.attempts[0]?.participants).toMatchObject([
    {
      caseId: 'api',
      present: true,
      structuralValid: true,
      validation: { kind: 'ok' },
    },
    {
      caseId: 'missing',
      present: false,
      structuralValid: false,
      rawOutcome: null,
    },
  ]);
  expect(trace.attempts[1]?.participants).toMatchObject([
    {
      caseId: 'countries',
      present: true,
      structuralValid: true,
      rawOutcome: 'skip',
      validation: { kind: 'unresolved' },
    },
    {
      caseId: 'language',
      present: true,
      structuralValid: true,
      validation: { kind: 'ok' },
    },
  ]);
  expect(trace.attempts[2]?.participants).toMatchObject([
    {
      caseId: 'records',
      present: true,
      structuralValid: false,
      rawOutcome: 'maybe',
    },
    {
      caseId: 'services',
      present: true,
      structuralValid: true,
      validation: { kind: 'ok' },
    },
  ]);
  const report = score(trace, caseIds);
  expect(report).toMatchObject({
    counts: {
      attempts: 7,
      expectedParticipants: 10,
      completedResponses: 3,
      completeResponses: 1,
      presentParticipants: 5,
      structurallyValidParticipants: 4,
      groundedParticipants: 3,
    },
    attemptsByDisposition: {
      completed: 3,
      generation_failed: 0,
      unproven_completion: 1,
      refused: 1,
      timeout: 1,
      transport_failure: 1,
    },
    metrics: {
      completedResponseSchemaValidity: ratio(1, 3),
      itemPresence: ratio(5, 6),
      itemStructuralValidity: ratio(4, 6),
      finalAcceptance: ratio(3, 11),
    },
    gates: { completedResponseSchemaValidity: 'fail' },
  });

  const undecidable = ['api', 'status'] as const;
  const uncertainTrace = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(undecidable),
      [
        group(['api'], supported),
        { caseIds: ['status'], reply: { kind: 'status_only', status: 400 } },
      ],
      time(),
    ),
  );
  expect(score(uncertainTrace, undecidable)).toMatchObject({
    counts: {
      attempts: 2,
      completedResponses: 1,
      completeResponses: 1,
      presentParticipants: 1,
    },
    metrics: { completedResponseSchemaValidity: ratio(1, 1) },
    gates: { completedResponseSchemaValidity: 'inconclusive' },
    qualification: 'not_evaluated',
  });
});

it('scores raw and final verdicts against independent factual and semantic references', async () => {
  const caseIds = [
    'api',
    'records',
    'services',
    'accounts',
    'countries',
    'language',
    'pending',
    'missing',
  ] as const;
  const trace = accepted(
    await executeScreeningEvaluationV3(
      profile,
      inputs(caseIds),
      [
        group(['api', 'records'], replies.records, replies.api),
        group(['services', 'accounts'], replies.services, replies.accounts),
        group(['countries', 'language'], replies.countries, replies.language),
        group(['missing']),
      ],
      time(),
    ),
  );
  // Supply an earlier completed failure to the scorer without adding retry execution.
  const apiParticipant = trace.attempts[0]?.participants[0];
  if (apiParticipant?.caseId !== 'api') {
    throw new Error('Missing admitted API participant');
  }
  const failed: EvaluationAttemptV3 = {
    attemptId: 'first-generation-error',
    disposition: 'generation_failed',
    completion: 'evidenced',
    envelope: null,
    generationEvidence: {
      kind: 'evidenced_generation_failure',
      status: 400,
      code: 'json_validate_failed',
    },
    participants: [
      {
        caseId: 'api',
        admittedBasis: apiParticipant.admittedBasis,
        id: 'p1',
        present: false,
        structuralValid: false,
        rawOutcome: null,
        validation: null,
        factualEvidence: [],
      },
    ],
  };
  const history: EvaluationTraceV3 = {
    ...trace,
    attempts: [failed, ...trace.attempts],
  };
  const report = score(history, caseIds);
  expect(report).toMatchObject({
    mode: 'offline_scripted',
    qualification: 'not_evaluated',
    counts: {
      attempts: 5,
      completedResponses: 5,
      completeResponses: 3,
      expectedParticipants: 8,
      presentParticipants: 6,
      structurallyValidParticipants: 6,
      groundedParticipants: 5,
      rawCategoriesMissing: 2,
      criticalFalseSkips: 1,
      acceptedSkips: 1,
      suggestedInspection: 4,
      referenceRelevantRecommended: 2,
      referenceIrrelevantMaybe: 0,
      unresolved: 3,
    },
    attemptsByDisposition: { generation_failed: 1, completed: 4 },
    metrics: {
      completedResponseSchemaValidity: ratio(3, 5),
      itemPresence: ratio(6, 8),
      itemStructuralValidity: ratio(6, 8),
      finalAcceptance: ratio(5, 8),
      rawFalseSkip: ratio(2, 6),
      rawFalseSkipUpperBound: ratio(4, 6),
      finalFalseSkip: ratio(1, 7),
      worthExploringPrecision: ratio(2, 3),
      worthExploringRecall: ratio(2, 4),
      technicalRecognition: ratio(1, 6),
      semanticSupport: ratio(3, 6),
    },
    criticalFacts: {
      rawInventions: 2,
      finalInventions: 0,
      materialOmissions: 1,
    },
    gates: {
      rawFalseSkipUpperBound: 'fail',
      finalFalseSkip: 'fail',
      worthExploringPrecision: 'fail',
      worthExploringRecall: 'fail',
      technicalRecognition: 'fail',
      criticalFalseSkips: 'fail',
      criticalInventions: 'fail',
    },
  });
  expect(report.cases).toEqual(
    expect.arrayContaining([
      {
        caseId: 'api',
        firstAttempt: {
          attemptId: failed.attemptId,
          disposition: 'generation_failed',
          rawOutcome: null,
        },
        final: 'worth_exploring',
      },
      expect.objectContaining({ caseId: 'accounts', final: 'worth_exploring' }),
      expect.objectContaining({ caseId: 'services', final: 'skip' }),
    ]),
  );
  const rawByCase = Object.fromEntries(
    report.cases.map(({ caseId, firstAttempt }) => [
      caseId,
      firstAttempt === null ? 'not_dispatched' : firstAttempt.rawOutcome,
    ]),
  );
  expect(rawByCase).toEqual({
    api: null,
    records: 'maybe',
    services: 'skip',
    accounts: 'worth_exploring',
    countries: 'skip',
    language: 'worth_exploring',
    pending: 'not_dispatched',
    missing: null,
  });
  for (const row of Object.values(report.matrix)) {
    expect(Object.keys(row).toSorted()).toEqual([
      'deferred',
      'failed',
      'maybe',
      'missing',
      'pending',
      'refused',
      'skip',
      'worth_exploring',
    ]);
  }
  expect(report.matrix).toMatchObject({
    worth_exploring: { worth_exploring: 2, maybe: 0, skip: 1, pending: 1 },
    maybe: { maybe: 1, skip: 0 },
    skip: { worth_exploring: 1 },
  });
});

it('keeps independent adjudication out of execution', async () => {
  const caseIds = ['api', 'records'] as const;
  const catalog = inputs(caseIds);
  const [apiInput, recordsInput] = catalog.cases;
  if (apiInput?.caseId !== 'api' || recordsInput?.caseId !== 'records') {
    throw new Error('Missing distinct fixture vacancies');
  }
  const apiBasis = accepted(
    prepareScreeningBasis(profile, apiInput.vacancy),
  ).identity;
  const recordsBasis = accepted(
    prepareScreeningBasis(profile, recordsInput.vacancy),
  ).identity;
  expect(apiBasis.recordId).not.toBe(recordsBasis.recordId);
  const trace = accepted(
    await executeScreeningEvaluationV3(
      profile,
      catalog,
      [group(caseIds, replies.records, replies.api)],
      time(),
    ),
  );
  const original = structuredClone(trace);
  const references = labels(caseIds);
  const firstOpinion = adjudication(caseIds);
  const alternate = {
    ...firstOpinion,
    cases: firstOpinion.cases.map((row) =>
      row.caseId === 'records'
        ? {
            ...row,
            links: [
              { index: 0, verdict: 'supported' },
              { index: 1, verdict: 'supported' },
            ] as const,
          }
        : row,
    ),
  };
  const first = accepted(
    scoreScreeningEvaluationV3(trace, references, firstOpinion),
  );
  const narrowAnnotations = {
    ...references,
    cases: references.cases.map((row) =>
      row.kind === 'decision' && row.caseId === 'api'
        ? { ...row, technical: row.technical.filter(({ id }) => id === 'node') }
        : row,
    ),
  };
  const second = accepted(
    scoreScreeningEvaluationV3(trace, narrowAnnotations, alternate),
  );
  expect(trace).toStrictEqual(original);
  expect(trace.attempts[0]?.participants[1]).toMatchObject({
    caseId: 'records',
    structuralValid: true,
    rawOutcome: 'maybe',
    validation: {
      kind: 'ok',
      value: {
        outcome: 'maybe',
        links: [
          {
            relation: 'transfers',
            evidence: [
              {
                quote:
                  'Catalog antique botanical labels by handwriting reference.',
              },
            ],
          },
          { relation: 'uncertain' },
        ],
      },
    },
  });
  expect(first.metrics.semanticSupport).toEqual(ratio(2, 3));
  expect(second.metrics.semanticSupport).toEqual(ratio(3, 3));
  expect(first.metrics.technicalRecognition).toEqual(ratio(1, 6));
  expect(second.metrics.technicalRecognition).toEqual(ratio(1, 1));
  expect(first.gates.technicalRecognition).toBe('fail');
  expect(second.gates).toMatchObject({
    technicalRecognition: 'pass',
    rawFalseSkipUpperBound: 'pass',
    finalFalseSkip: 'pass',
    criticalFalseSkips: 'pass',
    criticalInventions: 'pass',
    worthExploringPrecision: 'pass',
    worthExploringRecall: 'pass',
    completedResponseSchemaValidity: 'pass',
  });
  expect(first.metrics.completedResponseSchemaValidity).toEqual(ratio(1, 1));
  expect(first.metrics.completedResponseSchemaValidity).toEqual(
    second.metrics.completedResponseSchemaValidity,
  );
  expect(first.matrix).toEqual(second.matrix);

  expect(
    scoreScreeningEvaluationV3(trace, labels(['api', 'accounts']), firstOpinion)
      .kind,
  ).toBe('unresolved');
  expect(
    scoreScreeningEvaluationV3(trace, references, adjudication(['api'])).kind,
  ).toBe('unresolved');
  const [attempt] = trace.attempts;
  if (!attempt) {
    throw new Error('Missing execution evidence');
  }
  const contradictory = {
    ...trace,
    attempts: [
      {
        ...attempt,
        participants: attempt.participants.map((row) => ({ ...row, id: 'p1' })),
      },
    ],
  };
  expect(
    scoreScreeningEvaluationV3(contradictory, references, firstOpinion).kind,
  ).toBe('unresolved');

  const [api, records] = attempt.participants;
  if (api?.validation?.kind !== 'ok' || records?.validation?.kind !== 'ok') {
    throw new Error(
      'Expected two accepted decisions with distinct vacancy bases',
    );
  }
  const apiDecision = api.validation.value;
  const recordsDecision = records.validation.value;
  expect(api).toMatchObject({ caseId: 'api', admittedBasis: apiBasis });
  expect(records).toMatchObject({
    caseId: 'records',
    admittedBasis: recordsBasis,
  });
  expect(apiDecision).toMatchObject({
    id: api.id,
    basis: apiBasis,
    outcome: api.rawOutcome,
  });
  expect(recordsDecision).toMatchObject({
    id: records.id,
    basis: recordsBasis,
    outcome: records.rawOutcome,
  });
  // Swap only the decision bases, keeping both IDs and both bases unique.
  const wrongBasis = {
    ...trace,
    attempts: [
      {
        ...attempt,
        participants: [
          {
            ...api,
            validation: {
              ...api.validation,
              value: { ...apiDecision, basis: recordsBasis },
            },
          },
          {
            ...records,
            validation: {
              ...records.validation,
              value: { ...recordsDecision, basis: apiBasis },
            },
          },
        ],
      },
    ],
  };
  expect(
    scoreScreeningEvaluationV3(wrongBasis, references, firstOpinion).kind,
  ).toBe('unresolved');
});

it('keeps undefined denominators visible and gives them no gate credit', () => {
  const caseIds = ['deferred'] as const;
  const idle: EvaluationTraceV3 = {
    schemaVersion: 3,
    mode: 'offline_scripted',
    cohort: 'tuning',
    revision: 'v3-development',
    cases: [{ caseId: 'deferred', disposition: 'deferred' }],
    attempts: [],
  };
  const report = score(idle, caseIds);
  expect(report).toMatchObject({
    qualification: 'not_evaluated',
    counts: { attempts: 0, acceptedSkips: 0, unresolved: 1 },
    matrix: { skip: { deferred: 1 } },
    metrics: {
      finalAcceptance: ratio(0, 1),
      completedResponseSchemaValidity: ratio(0, 0),
      itemPresence: ratio(0, 0),
      technicalRecognition: ratio(0, 0),
      rawFalseSkip: ratio(0, 0),
      rawFalseSkipUpperBound: ratio(0, 0),
      finalFalseSkip: ratio(0, 0),
      worthExploringPrecision: ratio(0, 0),
      worthExploringRecall: ratio(0, 0),
    },
    gates: {
      completedResponseSchemaValidity: 'undefined',
      technicalRecognition: 'undefined',
      rawFalseSkipUpperBound: 'undefined',
      finalFalseSkip: 'undefined',
      worthExploringPrecision: 'undefined',
      worthExploringRecall: 'undefined',
    },
  });
});

it('counts positive 400 generation evidence as a completed failed response', async () => {
  const caseIds = ['api', 'records'] as const;
  const trace = accepted(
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
  expect(trace.attempts).toMatchObject([
    {
      disposition: 'generation_failed',
      completion: 'evidenced',
      generationEvidence: {
        kind: 'evidenced_generation_failure',
        status: 400,
        code: 'json_validate_failed',
      },
      participants: [
        { caseId: 'api', present: false, rawOutcome: null },
        { caseId: 'records', present: false, rawOutcome: null },
      ],
    },
  ]);
  expect(score(trace, caseIds)).toMatchObject({
    counts: {
      attempts: 1,
      completedResponses: 1,
      completeResponses: 0,
      expectedParticipants: 2,
      presentParticipants: 0,
      structurallyValidParticipants: 0,
      groundedParticipants: 0,
    },
    metrics: {
      completedResponseSchemaValidity: ratio(0, 1),
      itemPresence: ratio(0, 2),
    },
  });
});
