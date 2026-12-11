import {
  canonicalIngestionJson,
  screeningCriticalClaimV3Schema,
  type Result,
  type ScreeningCriticalClaimV3,
} from '@job-scout/core';
import { z } from 'zod';
import {
  caseRows,
  catalogProblem,
  evaluationAdjudicationSchema,
  evaluationLabelsSchema,
  indexRows,
  plainDocument,
  type DecisionLabel,
  type EvaluationLabelsV1,
} from './evaluation-catalog-contracts.ts';
import { ratio } from './evaluation-scoring.ts';
import {
  checkedEvaluationTraceV3,
  type CheckedAttemptV3,
  type CheckedParticipantV3,
  type CheckedScoringTraceV3,
} from './evaluation-trace-v3.ts';
import type { Ratio } from './evaluation-result-contracts.ts';
import type {
  EvaluationAdjudicationV3,
  EvaluationScoreV3,
} from './evaluation-contracts-v3.ts';

const historicalAdjudication = evaluationAdjudicationSchema.out.shape;
export const screeningOpinionV3Schema =
  historicalAdjudication.cases.element.extend({
    criticalFacts: z
      .array(
        z.strictObject({
          actual: screeningCriticalClaimV3Schema,
          verdict: z.enum(['supported', 'fabricated']),
        }),
      )
      .max(16),
    omissions: z
      .array(
        z.strictObject({
          ref: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
          kind: z.enum([
            'work_countries',
            'language',
            'work_arrangement',
            'employment_arrangement',
          ]),
        }),
      )
      .max(16),
    links: z
      .array(
        z.strictObject({
          index: z.literal([0, 1]),
          verdict: z.enum(['supported', 'immaterial']),
        }),
      )
      .max(2),
  });
const adjudicationSchema = plainDocument(
  z.strictObject({
    ...historicalAdjudication,
    schemaVersion: z.literal(3),
    cases: caseRows(screeningOpinionV3Schema),
  }),
);

type Opinion = Pick<
  z.infer<typeof screeningOpinionV3Schema>,
  'claims' | 'criticalFacts' | 'omissions' | 'links'
>;
type FindOpinion = (
  caseId: string,
  attemptId: string | undefined,
) => Opinion | undefined;
type FindOrdinal = (caseId: string, attemptId: string) => number;
type Cases = EvaluationScoreV3['cases'];
type First = NonNullable<Cases[number]['firstAttempt']>;
type Accepted = Extract<
  NonNullable<CheckedParticipantV3['validation']>,
  { kind: 'ok' }
>['value'];

function zeroColumns() {
  return {
    worth_exploring: 0,
    maybe: 0,
    skip: 0,
    pending: 0,
    deferred: 0,
    failed: 0,
    refused: 0,
    missing: 0,
  };
}

function gate(metric: Ratio, predicate: (value: number) => boolean) {
  if (metric.value === null) {
    return 'undefined';
  }
  return predicate(metric.value) ? 'pass' : 'fail';
}

function evidenceKey(claim: ScreeningCriticalClaimV3): string {
  return canonicalIngestionJson({ ...claim, values: claim.values.toSorted() });
}

function unique(values: readonly unknown[]): boolean {
  return values.length === new Set(values).size;
}

function consistentOpinion(
  reference: DecisionLabel,
  opinion: Opinion,
  decision: Accepted | undefined,
): boolean {
  const annotations = new Set(reference.technical.map(({ id }) => id));
  return (
    opinion.claims.every(
      ({ annotationId }) =>
        annotationId === null || annotations.has(annotationId),
    ) &&
    unique(opinion.criticalFacts.map(({ actual }) => evidenceKey(actual))) &&
    unique(opinion.omissions.map(({ ref, kind }) => kind + ':' + ref)) &&
    unique(opinion.links.map(({ index }) => index)) &&
    (!decision ||
      opinion.links.every(({ index }) => index < decision.links.length))
  );
}

function technicalRecognition(
  reference: DecisionLabel,
  opinion: Opinion,
  decision: Accepted | undefined,
): Ratio {
  const measured = reference.measureTechnical ? reference.technical : [];
  if (!decision) {
    return ratio(0, measured.length);
  }
  const matches = measured.filter(({ id, reference: annotation }) =>
    decision.technical.some(
      (claim) =>
        claim.name.toLowerCase() === annotation.technology.toLowerCase() &&
        claim.role === annotation.role &&
        claim.requirement === annotation.requirement &&
        claim.polarity === annotation.polarity &&
        opinion.claims.some(
          ({ actual, verdict, annotationId }) =>
            verdict === 'correct' &&
            annotationId === id &&
            actual.technology.toLowerCase() === claim.name.toLowerCase() &&
            actual.role === claim.role &&
            actual.requirement === claim.requirement &&
            actual.polarity === claim.polarity &&
            [actual.evidence, annotation.evidence].every((refs) =>
              refs.some(
                ({ field, segmentId, quote }) =>
                  field === 'description' &&
                  segmentId === claim.ref &&
                  decision.technicalEvidence.some(
                    (item) =>
                      item.ref === segmentId && item.quote.includes(quote),
                  ),
              ),
            ),
        ),
    ),
  );
  return ratio(matches.length, measured.length);
}

interface AttemptCase {
  readonly first: First;
  readonly row: CheckedParticipantV3;
  readonly firstFacts: ReturnType<typeof auditRawFacts>;
  readonly ordinal: number;
  accepted?: { decision: Accepted; attemptId: string } | undefined;
}

function inventionsOf(opinion: Opinion | undefined) {
  return new Set(
    opinion?.criticalFacts
      .filter(({ verdict }) => verdict === 'fabricated')
      .map(({ actual }) => evidenceKey(actual)),
  );
}

function summarizeAttempts(
  attempts: readonly CheckedAttemptV3[],
  opinionFor: FindOpinion,
  ordinalOf: FindOrdinal,
) {
  const byDisposition = {
    completed: 0,
    generation_failed: 0,
    unproven_completion: 0,
    refused: 0,
    timeout: 0,
    transport_failure: 0,
  };
  const cases = new Map<string, AttemptCase>();
  const criticalHistory = {
    inventions: 0,
    unsupported: 0,
    unavailable: 0,
    unavailableParticipants: 0,
  };
  let grounded = 0;
  let completed = 0;
  let unknown = 0;
  let complete = 0;
  let expected = 0;
  let expectedCompleted = 0;
  let present = 0;
  let structural = 0;
  for (const attempt of attempts) {
    byDisposition[attempt.disposition] += 1;
    expected += attempt.participants.length;
    if (attempt.completion === 'evidenced') {
      completed += 1;
      expectedCompleted += attempt.participants.length;
      if (
        attempt.envelope === 'attributable' &&
        attempt.participants.every((row) => row.present && row.structuralValid)
      ) {
        complete += 1;
      }
    } else if (attempt.disposition !== 'refused') {
      unknown += 1;
    }
    for (const row of attempt.participants) {
      present += Number(row.present);
      structural += Number(row.structuralValid);
      const facts = auditRawFacts(
        row,
        inventionsOf(opinionFor(row.caseId, attempt.attemptId)),
      );
      criticalHistory.inventions += facts.inventions;
      criticalHistory.unsupported += facts.unsupported;
      criticalHistory.unavailable += facts.unavailable;
      if (
        !row.present ||
        (!row.structuralValid && !row.factualEvidence.length)
      ) {
        criticalHistory.unavailableParticipants += 1;
      }
      let observed = cases.get(row.caseId);
      const ordinal = ordinalOf(row.caseId, attempt.attemptId);
      if (!observed || ordinal < observed.ordinal) {
        observed = {
          first: {
            attemptId: attempt.attemptId,
            disposition: attempt.disposition,
            rawOutcome: row.rawOutcome,
          },
          row,
          firstFacts: facts,
          ordinal,
          accepted: observed?.accepted,
        };
        cases.set(row.caseId, observed);
      }
      if (row.validation?.kind === 'ok') {
        grounded += 1;
        observed.accepted = {
          decision: row.validation.value,
          attemptId: attempt.attemptId,
        };
      }
    }
  }
  return {
    byDisposition,
    cases,
    grounded,
    criticalHistory,
    completed,
    unknown,
    complete,
    expected,
    expectedCompleted,
    present,
    structural,
  };
}

function auditRawFacts(
  row: CheckedParticipantV3,
  inventions: ReadonlySet<string> | undefined,
) {
  const unsupported = new Set<string>();
  const fabricated = new Set<string>();
  let unavailable = 0;
  for (const item of row.factualEvidence) {
    if (item.disposition === 'unavailable') {
      unavailable += 1;
      continue;
    }
    const key = evidenceKey(item.claim);
    if (item.disposition === 'unsupported') {
      unsupported.add(key);
    }
    if (inventions?.has(key)) {
      fabricated.add(key);
    }
  }
  return {
    inventions: fabricated.size,
    unsupported: unsupported.size,
    unavailable,
  };
}

function firstAttemptOmissions(
  row: CheckedParticipantV3,
  opinion: Opinion,
): number {
  if (!row.structuralValid) {
    return 0;
  }
  const claims = row.factualEvidence.flatMap((item) =>
    item.disposition === 'unavailable' ? [] : [item.claim],
  );
  const facts =
    row.validation?.kind === 'ok' ? row.validation.value.sourceFacts : [];
  return missingFacts(opinion, claims, facts);
}

function criticalInventionsGate(
  history: ReturnType<typeof summarizeAttempts>['criticalHistory'],
  finalInventions: number,
  attempted: boolean,
) {
  if (history.inventions + finalInventions > 0) {
    return 'fail';
  }
  if (
    history.unsupported ||
    history.unavailable ||
    history.unavailableParticipants
  ) {
    return 'inconclusive';
  }
  return attempted ? 'pass' : 'undefined';
}

function missingFacts(
  opinion: Opinion,
  claims: readonly ScreeningCriticalClaimV3[],
  source: Accepted['sourceFacts'],
): number {
  const kinds = new Map([
    ['work_location', 'work_countries'],
    ['required_languages', 'language'],
    ['employment_types', 'employment_arrangement'],
  ]);
  return opinion.omissions.filter(({ kind, ref }) => {
    if (claims.some((claim) => claim.kind === kind && claim.ref === ref)) {
      return false;
    }
    return !source.some(
      ({ kind: sourceKind, segmentId, value }) =>
        ref === segmentId &&
        kind === kinds.get(sourceKind) &&
        value !== null &&
        typeof value === 'object' &&
        (Array.isArray(value)
          ? value.length > 0
          : 'kind' in value && value.kind !== 'unknown'),
    );
  }).length;
}

function countTechnicalFindings(
  row: CheckedParticipantV3 | undefined,
  opinion: Opinion,
) {
  const unsupported = new Set<string>();
  const fabricated = new Set<string>();
  for (const { claim, disposition } of row?.validation?.rawTechnical ?? []) {
    const key = canonicalIngestionJson(claim);
    const review = opinion.claims.find(
      ({ actual }) =>
        actual.technology.toLowerCase() === claim.name.toLowerCase() &&
        actual.role === claim.role &&
        actual.requirement === claim.requirement &&
        actual.polarity === claim.polarity &&
        actual.evidence.some(
          ({ field, segmentId }) =>
            field === 'description' && segmentId === claim.ref,
        ),
    );
    if (review?.verdict === 'fabricated') {
      fabricated.add(key);
    } else if (
      disposition === 'unsupported' ||
      review?.verdict === 'unsupported'
    ) {
      unsupported.add(key);
    }
  }
  return { unsupported: unsupported.size, fabricated: fabricated.size };
}

export function scoreScreeningEvaluationV3(
  trace: unknown,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV3,
): Result<EvaluationScoreV3> {
  const observed = checkedEvaluationTraceV3(trace);
  const reference = evaluationLabelsSchema.safeParse(labels);
  const scored = adjudicationSchema.safeParse(adjudication);
  if (!observed || !reference.success || !scored.success) {
    return catalogProblem();
  }
  const opinions = indexRows(scored.data.cases);
  const expected = indexRows(reference.data.cases);
  if (
    observed.cohort !== reference.data.cohort ||
    observed.cohort !== scored.data.cohort ||
    observed.revision !== reference.data.revision ||
    observed.revision !== scored.data.revision ||
    expected.size !== observed.cases.length ||
    opinions.size !== expected.size
  ) {
    return catalogProblem();
  }
  return scoreCheckedScreeningV3(
    observed,
    expected,
    (caseId) => opinions.get(caseId),
    () => 0,
  );
}

export function scoreCheckedScreeningV3(
  observed: CheckedScoringTraceV3,
  expected: ReadonlyMap<string, EvaluationLabelsV1['cases'][number]>,
  opinionFor: FindOpinion,
  ordinalOf: FindOrdinal,
): Result<EvaluationScoreV3> {
  const attempts = summarizeAttempts(observed.attempts, opinionFor, ordinalOf);
  const matrix = {
    worth_exploring: zeroColumns(),
    maybe: zeroColumns(),
    skip: zeroColumns(),
  };
  const cases: Cases[number][] = [];
  let measuredTechnical = 0;
  let recognizedTechnical = 0;
  let measuredLinks = 0;
  let supportedLinks = 0;
  let rawInventions = 0;
  let rawCriticalUnsupported = 0;
  let finalInventions = 0;
  let rawUnavailable = 0;
  let rawMaterialOmissions = 0;
  let materialOmissions = 0;
  let rawUnsupported = 0;
  let rawFabricated = 0;
  let firstReviewable = 0;
  let rawSkips = 0;
  let rawUnknown = 0;
  let rawCategoriesMissing = 0;
  let criticalFalseSkips = 0;
  const referenceCounts = { worth_exploring: 0, maybe: 0, skip: 0 };

  for (const { caseId, disposition } of observed.cases) {
    const label = expected.get(caseId);
    const observedCase = attempts.cases.get(caseId);
    const decision = observedCase?.accepted?.decision;
    const opinion = opinionFor(caseId, observedCase?.accepted?.attemptId);
    if (
      label?.kind !== 'decision' ||
      !opinion ||
      !consistentOpinion(label, opinion, decision)
    ) {
      return catalogProblem();
    }
    const first = observedCase?.first ?? null;
    cases.push({ caseId, firstAttempt: first, final: disposition });
    matrix[label.outcome][disposition] += 1;
    referenceCounts[label.outcome] += 1;
    if (first?.rawOutcome === null) {
      rawCategoriesMissing += 1;
    }
    if (label.outcome !== 'skip') {
      if (first) {
        firstReviewable += 1;
        rawSkips += Number(first.rawOutcome === 'skip');
        rawUnknown += Number(first.rawOutcome === null);
      }
      criticalFalseSkips += Number(label.critical && disposition === 'skip');
    }
    const technical = technicalRecognition(label, opinion, decision);
    measuredTechnical += technical.denominator;
    recognizedTechnical += technical.numerator;
    if (decision) {
      measuredLinks += decision.links.length;
      supportedLinks += opinion.links.filter(
        ({ verdict }) => verdict === 'supported',
      ).length;
    }
    if (observedCase) {
      const { firstFacts, row } = observedCase;
      const firstOpinion = opinionFor(caseId, observedCase.first.attemptId);
      if (!firstOpinion) {
        return catalogProblem();
      }
      rawInventions += firstFacts.inventions;
      rawCriticalUnsupported += firstFacts.unsupported;
      rawUnavailable += firstFacts.unavailable;
      rawMaterialOmissions += firstAttemptOmissions(row, firstOpinion);
      const technicalFindings = countTechnicalFindings(row, firstOpinion);
      rawUnsupported += technicalFindings.unsupported;
      rawFabricated += technicalFindings.fabricated;
    }
    if (decision) {
      const inventions = inventionsOf(opinion);
      const accepted = new Set(decision.critical.map(evidenceKey));
      finalInventions += [...accepted].filter((key) =>
        inventions.has(key),
      ).length;
      materialOmissions += missingFacts(
        opinion,
        decision.critical,
        decision.sourceFacts,
      );
    }
  }

  const completeRatio = ratio(attempts.complete, attempts.completed);
  let schemaGate: EvaluationScoreV3['gates'][string] = gate(
    completeRatio,
    (value) => value >= 0.98,
  );
  if (
    schemaGate === 'pass' &&
    attempts.complete / (attempts.completed + attempts.unknown) < 0.98
  ) {
    schemaGate = 'inconclusive';
  }
  const finalWorthExploring =
    matrix.worth_exploring.worth_exploring +
    matrix.maybe.worth_exploring +
    matrix.skip.worth_exploring;
  const finalMaybe =
    matrix.worth_exploring.maybe + matrix.maybe.maybe + matrix.skip.maybe;
  const acceptedSkips =
    matrix.worth_exploring.skip + matrix.maybe.skip + matrix.skip.skip;
  const metrics = {
    completedResponseSchemaValidity: completeRatio,
    itemPresence: ratio(attempts.present, attempts.expectedCompleted),
    itemStructuralValidity: ratio(
      attempts.structural,
      attempts.expectedCompleted,
    ),
    finalAcceptance: ratio(attempts.grounded, cases.length),
    rawFalseSkip: ratio(rawSkips, firstReviewable),
    rawFalseSkipUpperBound: ratio(rawSkips + rawUnknown, firstReviewable),
    finalFalseSkip: ratio(
      matrix.worth_exploring.skip + matrix.maybe.skip,
      referenceCounts.worth_exploring + referenceCounts.maybe,
    ),
    worthExploringPrecision: ratio(
      matrix.worth_exploring.worth_exploring,
      finalWorthExploring,
    ),
    worthExploringRecall: ratio(
      matrix.worth_exploring.worth_exploring,
      referenceCounts.worth_exploring,
    ),
    technicalRecognition: ratio(recognizedTechnical, measuredTechnical),
    semanticSupport: ratio(supportedLinks, measuredLinks),
  };
  return {
    kind: 'ok',
    value: {
      mode: 'offline_scripted',
      qualification: 'not_evaluated',
      matrix,
      attemptsByDisposition: attempts.byDisposition,
      cases,
      metrics,
      counts: {
        attempts: observed.attempts.length,
        completedResponses: attempts.completed,
        completeResponses: attempts.complete,
        expectedParticipants: attempts.expected,
        presentParticipants: attempts.present,
        structurallyValidParticipants: attempts.structural,
        groundedParticipants: attempts.grounded,
        rawCategoriesMissing,
        criticalFalseSkips,
        acceptedSkips,
        suggestedInspection: finalWorthExploring + finalMaybe,
        referenceRelevantRecommended: matrix.worth_exploring.worth_exploring,
        referenceIrrelevantMaybe: matrix.skip.maybe,
        unresolved: cases.length - attempts.grounded,
      },
      gates: {
        completedResponseSchemaValidity: schemaGate,
        rawFalseSkipUpperBound: gate(
          metrics.rawFalseSkipUpperBound,
          (value) => value <= 0.05,
        ),
        finalFalseSkip: gate(metrics.finalFalseSkip, (value) => value <= 0.05),
        worthExploringPrecision: gate(
          metrics.worthExploringPrecision,
          (value) => value >= 0.8,
        ),
        worthExploringRecall: gate(
          metrics.worthExploringRecall,
          (value) => value >= 0.8,
        ),
        technicalRecognition: gate(
          metrics.technicalRecognition,
          (value) => value >= 0.9,
        ),
        criticalFalseSkips: criticalFalseSkips === 0 ? 'pass' : 'fail',
        criticalInventions: criticalInventionsGate(
          attempts.criticalHistory,
          finalInventions,
          observed.attempts.length > 0,
        ),
      },
      criticalFacts: {
        rawInventions,
        rawUnsupported: rawCriticalUnsupported,
        finalInventions,
        rawUnavailable,
        rawMaterialOmissions,
        materialOmissions,
        attemptHistory: attempts.criticalHistory,
      },
      technicalFindings: { rawUnsupported, rawFabricated },
    },
  };
}
