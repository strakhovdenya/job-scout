import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  buildScreeningRequestV3,
  decodeScreeningResponseV3,
} from '@job-scout/agent';
import {
  candidateProfileSchema,
  emptyScreeningCharge,
  hashIngestionJson,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  type ScreeningCriticalClaimV3,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import type {
  ScreeningAttemptV3,
  ScreeningParticipationV3,
  ScreeningWorkIdentityV3,
} from '@job-scout/firestore';
import { expect, it } from 'vitest';
import {
  scoreDurableScreeningEvaluationV3,
  type DurableEvaluationAdjudicationV3,
  type DurableScreeningTraceV3,
} from './durable-evaluation.ts';
import {
  evaluationInputsSchema,
  evaluationLabelsSchema,
} from './evaluation-catalog-contracts.ts';
import { accepted } from './test-fixtures/v3/cohort.ts';

const version = { schemaVersion: 3 } as const;
const charge = {
  requests: 1,
  inputTokens: 5_000,
  completionTokens: 400,
  combinedTokens: 5_400,
};
const observedUsage = {
  requests: 1,
  inputTokens: 250,
  completionTokens: 50,
  combinedTokens: 300,
};
const invented: ScreeningCriticalClaimV3 = {
  kind: 'language',
  relation: 'required',
  values: ['fr'],
  level: '',
  ref: 'd-1',
};
const react = {
  name: 'React',
  role: 'responsibility',
  requirement: 'unspecified',
  polarity: 'affirmed',
  ref: 'd-1',
} as const;

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function history() {
  const inputs = evaluationInputsSchema.parse(fixture('held-out.inputs.json'));
  const labels = evaluationLabelsSchema.parse(fixture('held-out.labels.json'));
  const profile = candidateProfileSchema.parse(fixture('profile.json'));
  const manifest = {
    ...version,
    cohort: 'held-out',
    groupSize: 2,
    datasetId: '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94',
    campaignId: 'synthetic-score-history',
    labelManifestDigest: hashIngestionJson(labels),
    inputDigest: hashIngestionJson(inputs),
    profile: {
      model: 'openai/gpt-oss-20b',
      maxInputTokens: 5_000,
      maxCompletionTokens: 400,
    },
  } as const;
  const campaignDigest = hashIngestionJson([
    'b1-controlled-evaluation-v1',
    manifest,
    'early-m3-screening-v3.2',
  ]);
  const rows = inputs.cases.map(({ caseId, vacancy }) => {
    const basis = accepted(prepareScreeningBasis(profile, vacancy));
    const identity: ScreeningWorkIdentityV3 = {
      ...version,
      caseId,
      campaignId: manifest.campaignId,
      campaignDigest,
      caseDigest: basis.identity.inputHash,
      basis: basis.identity,
    };
    return { identity, basis };
  });
  const [a, b] = rows;
  if (
    !a ||
    !b ||
    a.identity.caseId !== 'glass-ui' ||
    b.identity.caseId !== 'harbor-api'
  ) {
    throw new Error(
      'Expected the held-out technical case and its peer in pinned order',
    );
  }
  type Case = (typeof rows)[number];
  function request(cases: readonly Case[]) {
    const context = accepted(
      prepareScreeningContextV3(
        profile,
        cases.map(({ basis }) => basis),
      ),
    );
    return accepted(buildScreeningRequestV3(context, manifest.profile));
  }
  const member = {
    id: 'p1',
    outcome: 'maybe',
    links: [{ relation: 'uncertain', profileRefs: [], refs: ['d-99'] }],
    conditionRefs: [],
    critical: [invented],
    technical: [],
  };
  const discarded = decodeScreeningResponseV3(
    request([a, b]),
    JSON.stringify({
      results: [member, { id: 'p2', outcome: 'not-a-verdict' }],
    }),
  );
  const [later, invalid] = discarded.observations;
  expect(discarded.envelope).toBe('attributable');
  expect(later).toMatchObject({
    present: true,
    structuralValid: true,
    rawOutcome: 'maybe',
    validation: { kind: 'unresolved' },
    factualEvidence: [{ claim: invented }],
  });
  expect(invalid).toMatchObject({
    present: true,
    structuralValid: false,
    rawOutcome: null,
    validation: { kind: 'unresolved' },
  });
  const [finalObservation] = decodeScreeningResponseV3(
    request([a]),
    JSON.stringify({
      results: [
        {
          ...member,
          outcome: 'worth_exploring',
          critical: [],
          links: [
            {
              relation: 'supports',
              profileRefs: ['direction:frontend'],
              refs: ['d-1'],
            },
          ],
          technical: [react],
        },
      ],
    }),
  ).observations;
  const final = finalObservation?.validation;
  if (!later || !invalid || !finalObservation || final?.kind !== 'ok') {
    throw new Error(
      'Expected checked unresolved observations and one valid final decision',
    );
  }
  expect(final.value.technical).toEqual([react]);

  function attempt(
    id: string,
    logicalCommandId: string,
    cases: readonly Case[],
    delivery: ScreeningPhysicalReceiptV3['delivery'],
    disposition: ScreeningPhysicalReceiptV3['disposition'],
  ): ScreeningAttemptV3 {
    const responded = delivery === 'responded';
    const prepared = request(cases);
    let effectiveDebit = charge;
    if (responded) {
      effectiveDebit = observedUsage;
    } else if (delivery === 'unsent') {
      effectiveDebit = emptyScreeningCharge;
    }
    const evidence = {
      kind: responded ? ('reliable' as const) : ('absent' as const),
      exact: responded ? observedUsage : {},
      lowerBound: {},
      unrepresentable: [],
    };
    return {
      identity: {
        ...version,
        attemptId: digest(id),
        group: {
          members: cases.map(({ identity }, position) => ({
            identity,
            position,
            localId: 'p' + String(position + 1),
          })),
          requestDigest: prepared.requestHash,
          captureDigest: prepared.captureHash,
          bodyDigest: prepared.bodyHash,
        },
      },
      logicalCommandId,
      charge,
      state: 'settled',
      metering: {
        ...evidence,
        reservation: charge,
        effectiveDebit,
        uncertainLiability:
          delivery === 'possible' ? charge : emptyScreeningCharge,
      },
      receipt: {
        ...version,
        delivery,
        disposition,
        observedStart: delivery !== 'unsent',
        completion: responded ? 'evidenced' : 'unproven',
        envelope: responded ? 'attributable' : null,
        ...(responded ? { receiptDigest: digest(id + '-receipt') } : {}),
        metering: evidence,
      },
    };
  }
  const unsent = attempt('pre-send', 'first-command', [a], 'unsent', 'unsent');
  const lost = attempt(
    'lost-pair',
    'first-command',
    [b, a],
    'possible',
    'transport_failure',
  );
  const failed = attempt(
    'discarded-completion',
    'second-command',
    [a, b],
    'responded',
    'cleanup_failed',
  );
  const settled = attempt(
    'final-singleton',
    'third-command',
    [a],
    'responded',
    'completed',
  );
  function pointer(
    physical: ScreeningAttemptV3,
    ordinal: number,
    position: 0 | 1,
  ): ScreeningParticipationV3 {
    return {
      attemptId: physical.identity.attemptId,
      ordinal,
      position,
      localId: position === 0 ? 'p1' : 'p2',
      logicalCommandId: physical.logicalCommandId,
      disposition: 'unresolved',
    };
  }
  const trace: DurableScreeningTraceV3 = {
    ...version,
    mode: 'controlled_offline',
    manifest,
    campaignDigest,
    revision: inputs.revision,
    cases: [
      {
        caseId: a.identity.caseId,
        disposition: 'accepted',
        work: {
          identity: a.identity,
          nextEligibleAtMs: null,
          accepted: {
            ...version,
            attemptId: settled.identity.attemptId,
            position: 0,
            decision: final.value,
          },
          participations: [
            pointer(unsent, 1, 0),
            pointer(lost, 2, 1),
            { ...pointer(failed, 3, 0), observation: later },
            {
              ...pointer(settled, 4, 0),
              disposition: 'accepted',
              observation: finalObservation,
            },
          ],
        },
      },
      {
        caseId: b.identity.caseId,
        disposition: 'unresolved',
        work: {
          identity: b.identity,
          nextEligibleAtMs: null,
          accepted: null,
          participations: [
            pointer(lost, 1, 0),
            {
              ...pointer(failed, 2, 1),
              disposition: 'invalid',
              observation: invalid,
            },
          ],
        },
      },
      ...rows.slice(2).map(({ identity }) => ({
        caseId: identity.caseId,
        disposition: 'pending' as const,
        work: {
          identity,
          participations: [],
          accepted: null,
          nextEligibleAtMs: null,
        },
      })),
    ],
    attempts: [settled, failed, lost, unsent],
  };
  const adjudication: DurableEvaluationAdjudicationV3 = {
    ...version,
    campaignDigest,
    cases: [
      {
        caseId: a.identity.caseId,
        basis: a.identity.basis,
        omissions: [],
        observations: [
          {
            attemptId: failed.identity.attemptId,
            position: 0,
            criticalFacts: [{ actual: invented, verdict: 'fabricated' }],
            technical: [],
            links: [],
          },
          {
            attemptId: settled.identity.attemptId,
            position: 0,
            criticalFacts: [],
            links: [{ index: 0, verdict: 'supported' }],
            technical: [
              {
                actual: {
                  technology: 'React',
                  role: 'responsibility',
                  requirement: 'unspecified',
                  polarity: 'affirmed',
                  evidence: [
                    {
                      field: 'description',
                      segmentId: 'd-1',
                      quote: 'Build web interfaces with TypeScript and React.',
                    },
                  ],
                },
                verdict: 'correct',
                annotationId: 'react-duty',
              },
            ],
          },
        ],
      },
    ],
  };
  return {
    trace,
    labels,
    adjudication,
    unsent,
    lost,
    peerBasis: b.identity.basis,
  };
}

it('projects exact physical receipts and independent participant evidence', () => {
  const { trace, labels, adjudication, lost, peerBasis } = history();
  const score = scoreDurableScreeningEvaluationV3(trace, labels, adjudication);
  expect(score).toMatchObject({
    kind: 'scored',
    quality: {
      mode: 'controlled_offline',
      qualification: 'not_evaluated',
      counts: {
        attempts: 3,
        completedResponses: 2,
        completeResponses: 1,
        expectedParticipants: 5,
        presentParticipants: 3,
        structurallyValidParticipants: 2,
        groundedParticipants: 1,
        unresolved: 59,
      },
      metrics: {
        completedResponseSchemaValidity: {
          numerator: 1,
          denominator: 2,
          value: 0.5,
        },
        itemPresence: { numerator: 3, denominator: 3, value: 1 },
        itemStructuralValidity: { numerator: 2, denominator: 3, value: 2 / 3 },
        rawFalseSkip: { numerator: 0, denominator: 2, value: 0 },
        rawFalseSkipUpperBound: { numerator: 2, denominator: 2, value: 1 },
        finalAcceptance: { numerator: 1, denominator: 60, value: 1 / 60 },
        finalFalseSkip: { numerator: 0, denominator: 40, value: 0 },
        worthExploringPrecision: { numerator: 1, denominator: 1, value: 1 },
        worthExploringRecall: { numerator: 1, denominator: 20, value: 1 / 20 },
        technicalRecognition: { numerator: 1, denominator: 5, value: 0.2 },
      },
      criticalFacts: { rawInventions: 0, attemptHistory: { inventions: 1 } },
    },
  });
  if (score.kind !== 'scored') {
    throw new Error('Expected the checked campaign to be scored');
  }
  const firstPossible = {
    attemptId: lost.identity.attemptId,
    rawOutcome: null,
    disposition: 'transport_failure',
  };
  expect(
    score.quality.cases.find(({ caseId }) => caseId === 'glass-ui'),
  ).toMatchObject({
    firstAttempt: firstPossible,
    final: 'worth_exploring',
  });
  expect(
    score.quality.cases.find(({ caseId }) => caseId === 'harbor-api'),
  ).toMatchObject({
    firstAttempt: firstPossible,
    final: 'failed',
  });
  expect(score.quality.cases).toHaveLength(60);
  const pending = score.quality.cases.filter(
    ({ final }) => final === 'pending',
  );
  expect(pending).toHaveLength(58);
  expect(pending.map(({ caseId }) => caseId).toSorted()).toEqual(
    labels.cases
      .map(({ caseId }) => caseId)
      .filter((caseId) => caseId !== 'glass-ui' && caseId !== 'harbor-api')
      .toSorted(),
  );
  expect(pending.every(({ firstAttempt }) => firstAttempt === null)).toBe(true);

  const [acceptedCase, ...remaining] = trace.cases;
  const work = acceptedCase?.work;
  const result = work?.accepted;
  const generating = work?.participations.find(
    ({ attemptId, position }) =>
      attemptId === result?.attemptId && position === result.position,
  );
  const observation = generating?.observation;
  const validation = observation?.validation;
  if (
    !acceptedCase ||
    !work ||
    !result ||
    !generating ||
    !observation ||
    validation?.kind !== 'ok'
  ) {
    throw new Error(
      'Expected the checked generating decision in both representations',
    );
  }
  const wrongDecision = { ...result.decision, basis: peerBasis };
  const swapped: DurableScreeningTraceV3 = {
    ...trace,
    cases: [
      {
        ...acceptedCase,
        work: {
          ...work,
          accepted: { ...result, decision: wrongDecision },
          participations: work.participations.map((participation) =>
            participation === generating
              ? {
                  ...generating,
                  observation: {
                    ...observation,
                    validation: {
                      ...validation,
                      value: wrongDecision,
                    },
                  },
                }
              : participation,
          ),
        },
      },
      ...remaining,
    ],
  };
  expect(
    scoreDurableScreeningEvaluationV3(swapped, labels, adjudication),
  ).toMatchObject({ kind: 'refused' });
});

it('joins each semantic opinion to its exact attempt and participant position', () => {
  const { trace, labels, adjudication, unsent, peerBasis } = history();
  const [row] = adjudication.cases;
  const [badOpinion, goodOpinion] = row?.observations ?? [];
  const [technical] = goodOpinion?.technical ?? [];
  if (!row || !badOpinion || !goodOpinion || !technical) {
    throw new Error(
      'Expected two independent observation opinions, including a technical opinion',
    );
  }
  const withObservations = (
    observations: typeof row.observations,
  ): DurableEvaluationAdjudicationV3 => ({
    ...adjudication,
    cases: [{ ...row, observations }],
  });
  const original = scoreDurableScreeningEvaluationV3(
    trace,
    labels,
    adjudication,
  );
  expect(original).toMatchObject({
    kind: 'scored',
    quality: {
      metrics: {
        semanticSupport: { numerator: 1, denominator: 1 },
        technicalRecognition: { numerator: 1, denominator: 5 },
      },
    },
  });
  const changed = scoreDurableScreeningEvaluationV3(
    trace,
    labels,
    withObservations([
      badOpinion,
      {
        ...goodOpinion,
        links: [{ index: 0, verdict: 'immaterial' }],
        technical: [
          {
            actual: technical.actual,
            verdict: 'unsupported',
            annotationId: null,
          },
        ],
      },
    ]),
  );
  expect(changed).toMatchObject({
    kind: 'scored',
    quality: {
      metrics: {
        semanticSupport: { numerator: 0, denominator: 1 },
        technicalRecognition: { numerator: 0, denominator: 5 },
      },
    },
  });
  expect(
    scoreDurableScreeningEvaluationV3(
      trace,
      labels,
      withObservations([
        { ...badOpinion, attemptId: unsent.identity.attemptId },
        goodOpinion,
      ]),
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    scoreDurableScreeningEvaluationV3(
      trace,
      labels,
      withObservations([badOpinion, { ...goodOpinion, position: 1 }]),
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    scoreDurableScreeningEvaluationV3(trace, labels, {
      ...adjudication,
      cases: [{ ...row, basis: peerBasis }],
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(
    scoreDurableScreeningEvaluationV3(
      trace,
      labels,
      withObservations([badOpinion, goodOpinion, goodOpinion]),
    ),
  ).toMatchObject({ kind: 'refused' });
});
