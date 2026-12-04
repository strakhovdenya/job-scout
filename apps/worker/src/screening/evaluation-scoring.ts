import {
  canonicalIngestionJson,
  hashIngestionJson,
  type EligibilityClaim,
  type LanguageClaim,
  type Result,
  type ScreeningDecisionV2,
  type ScreeningOutcome,
} from '@job-scout/core';
import {
  catalogProblem,
  evaluationAdjudicationSchema,
  evaluationLabelsSchema,
  indexRows,
  joinedHeader,
  type EvaluationAdjudicationV1,
  type EvaluationLabelsV1,
  type LanguageEligibilityAdjudication,
} from './evaluation-catalog-contracts.ts';
import {
  evaluationRunSchema,
  usageKeySchema,
  type CriticalLanguageEligibilityCounts,
  type EvaluationCaseResult,
  type EvaluationRunV1,
  type OfflineEvaluationReportV1,
  type OutcomeColumn,
  type Ratio,
} from './evaluation-result-contracts.ts';

type ScoreCase =
  | EvaluationCaseResult
  | (Omit<Extract<EvaluationCaseResult, { kind: 'decision' }>, 'decision'> & {
      decision: ScreeningDecisionV2;
    });
type ScoreTrace = Omit<EvaluationRunV1, 'schemaVersion' | 'cases'> & {
  schemaVersion: 1 | 2;
  cases: readonly ScoreCase[];
};
type CommonReport = Omit<
  OfflineEvaluationReportV1,
  'schemaVersion' | 'instructionVersion' | 'screeningContractVersion' | 'model'
>;

export function ratio(numerator: number, denominator: number): Ratio {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator,
  };
}

function zeroColumns(): Record<OutcomeColumn, number> {
  return {
    worth_exploring: 0,
    maybe: 0,
    skip: 0,
    professional_out_of_scope: 0,
    pending: 0,
    deferred: 0,
    failed: 0,
    refused: 0,
    missing: 0,
  };
}

function zeroCounts(): OfflineEvaluationReportV1['counts'] {
  return {
    validCases: 0,
    decisionReferenceCases: 0,
    scopeReferenceCases: 0,
    acceptedDecisions: 0,
    professionalRemovals: 0,
    reviewableAfterScope: 0,
    pending: 0,
    deferred: 0,
    failed: 0,
    refused: 0,
    missing: 0,
    criticalFalseSkips: 0,
    criticalFalseScopeExclusions: 0,
    unsupportedDefinitiveExclusions: 0,
    falseScopeExclusions: 0,
    modelCalls: 0,
    scriptStarts: 0,
    rawCategoriesMissing: 0,
    incorrectClaims: 0,
    unsupportedClaims: 0,
    fabricatedClaims: 0,
    unadjudicatedClaims: 0,
  };
}

function zeroSemanticCounts(): CriticalLanguageEligibilityCounts {
  return {
    inventedLanguage: 0,
    inventedEligibility: 0,
    unadjudicatedLanguage: 0,
    unadjudicatedEligibility: 0,
  };
}

function definitiveCounts<T>(
  claims: readonly T[],
  opinions: readonly LanguageEligibilityAdjudication<T>[],
  definitive: (claim: T) => boolean,
): { invented: number; unadjudicated: number } {
  const oracle = new Map(
    opinions.map(({ actual, verdict }) => [
      canonicalIngestionJson(actual),
      verdict,
    ]),
  );
  const keys = new Set(claims.filter(definitive).map(canonicalIngestionJson));
  let invented = 0;
  let unadjudicated = 0;
  for (const key of keys) {
    const verdict = oracle.get(key);
    if (!verdict) {
      unadjudicated += 1;
    } else if (verdict !== 'supported') {
      invented += 1;
    }
  }
  return { invented, unadjudicated };
}

type Opinions = EvaluationAdjudicationV1['cases'][number];
function scoreSemanticStage(
  totals: CriticalLanguageEligibilityCounts,
  languages: readonly LanguageClaim[],
  eligibility: readonly EligibilityClaim[],
  oracle: Opinions,
): void {
  const language = definitiveCounts(
    languages,
    oracle.languageClaims,
    (claim) =>
      claim.requirement !== 'unspecified' ||
      claim.level !== null ||
      claim.polarity === 'negated',
  );
  const facts = definitiveCounts(
    eligibility,
    oracle.eligibilityClaims,
    (claim) => claim.value.kind !== 'unknown',
  );
  totals.inventedLanguage += language.invented;
  totals.unadjudicatedLanguage += language.unadjudicated;
  totals.inventedEligibility += facts.invented;
  totals.unadjudicatedEligibility += facts.unadjudicated;
}

function scoreTechnical(
  counts: OfflineEvaluationReportV1['counts'],
  oracle: Opinions,
  observed: ScoreCase | undefined,
): number {
  const byClaim = new Map(
    oracle.claims.map((opinion) => [
      canonicalIngestionJson(opinion.actual),
      opinion,
    ]),
  );
  const raw = new Set(
    (observed?.telemetry?.rawTechnical ?? []).map(canonicalIngestionJson),
  );
  for (const claim of raw) {
    switch (byClaim.get(claim)?.verdict) {
      case 'correct':
        break;
      case 'incorrect':
        counts.incorrectClaims += 1;
        break;
      case 'unsupported':
        counts.unsupportedClaims += 1;
        break;
      case 'fabricated':
        counts.fabricatedClaims += 1;
        break;
      case undefined:
        counts.unadjudicatedClaims += 1;
        break;
    }
  }
  const recognized = new Set<string>();
  if (observed?.kind === 'decision') {
    for (const claim of observed.decision.technical) {
      const opinion = byClaim.get(canonicalIngestionJson(claim));
      if (opinion?.verdict === 'correct') {
        recognized.add(opinion.annotationId);
      }
    }
  }
  return recognized.size;
}

interface DurableScoreRow {
  caseId: EvaluationLabelsV1['cases'][number]['caseId'];
  outcome: ScreeningOutcome | 'pending' | 'deferred' | 'failed' | 'refused';
  decision: ScreeningDecisionV2 | null;
  first?: { outcome: ScreeningOutcome | null };
}

export function scoreDurableProjection(
  rows: readonly DurableScoreRow[],
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
) {
  if (!joinedHeader(labels, adjudication)) {
    return null;
  }
  const observed = indexRows(rows);
  const opinions = indexRows(adjudication.cases);
  const matrix = {
    worth_exploring: zeroColumns(),
    maybe: zeroColumns(),
    skip: zeroColumns(),
  };
  const semantics = zeroSemanticCounts();
  let reviewable = 0;
  let firstReviewable = 0;
  let rawSkips = 0;
  let rawUnknown = 0;
  let criticalFalseSkips = 0;
  let finalWorthExploring = 0;
  let referenceWorthExploring = 0;
  let technicalRequired = 0;
  let technicalRecognized = 0;
  if (observed.size !== rows.length || opinions.size !== labels.cases.length) {
    return null;
  }
  for (const reference of labels.cases) {
    const row = observed.get(reference.caseId);
    const opinion = opinions.get(reference.caseId);
    if (!opinion || reference.kind !== 'decision') {
      return null;
    }
    const annotations = new Set(reference.technical.map(({ id }) => id));
    if (
      opinion.claims.some(
        ({ annotationId }) =>
          annotationId !== null && !annotations.has(annotationId),
      )
    ) {
      return null;
    }
    const outcome = row?.outcome ?? 'missing';
    matrix[reference.outcome][outcome] += 1;
    finalWorthExploring += Number(outcome === 'worth_exploring');
    referenceWorthExploring += Number(reference.outcome === 'worth_exploring');
    if (reference.outcome !== 'skip') {
      reviewable += 1;
      criticalFalseSkips += Number(reference.critical && outcome === 'skip');
      if (row?.first) {
        firstReviewable += 1;
        rawSkips += Number(row.first.outcome === 'skip');
        rawUnknown += Number(row.first.outcome === null);
      }
    }
    if (reference.critical && row?.decision) {
      scoreSemanticStage(
        semantics,
        row.decision.languages,
        row.decision.eligibility,
        opinion,
      );
    }
    if (reference.measureTechnical) {
      technicalRequired += annotations.size;
      const observedClaims = new Set(
        row?.decision?.technical.map(canonicalIngestionJson),
      );
      const recognized = new Set(
        opinion.claims
          .filter(
            ({ actual, verdict }) =>
              verdict === 'correct' &&
              observedClaims.has(canonicalIngestionJson(actual)),
          )
          .map(({ annotationId }) => annotationId),
      );
      technicalRecognized += recognized.size;
    }
  }
  return {
    matrix,
    criticalFalseSkips,
    criticalLanguageEligibility: semantics,
    finalFalseSkip: ratio(
      matrix.worth_exploring.skip + matrix.maybe.skip,
      reviewable,
    ),
    rawFalseSkip: ratio(rawSkips, firstReviewable),
    rawFalseSkipUpperBound: ratio(rawSkips + rawUnknown, firstReviewable),
    worthExploringPrecision: ratio(
      matrix.worth_exploring.worth_exploring,
      finalWorthExploring,
    ),
    worthExploringRecall: ratio(
      matrix.worth_exploring.worth_exploring,
      referenceWorthExploring,
    ),
    technicalRecognition: ratio(technicalRecognized, technicalRequired),
  };
}

export function scoreScreeningEvaluation(
  run: EvaluationRunV1,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): Result<OfflineEvaluationReportV1> {
  const trace = evaluationRunSchema.safeParse(run);
  if (!trace.success) {
    return catalogProblem();
  }
  const scored = scoreEvaluationTrace(trace.data, labels, adjudication);
  if (scored.kind !== 'ok') {
    return scored;
  }
  return {
    kind: 'ok',
    value: {
      ...scored.value,
      schemaVersion: 1,
      instructionVersion: 'early-m3-screening-v1',
      screeningContractVersion: 1,
      model: 'jobscout-scripted-v1',
    },
  };
}

export function scoreEvaluationTrace(
  trace: ScoreTrace,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): Result<CommonReport> {
  const references = evaluationLabelsSchema.safeParse(labels);
  const oracleDocument = evaluationAdjudicationSchema.safeParse(adjudication);
  if (
    !references.success ||
    !oracleDocument.success ||
    trace.cohort !== references.data.cohort ||
    trace.revision !== references.data.revision ||
    !joinedHeader(references.data, oracleDocument.data)
  ) {
    return catalogProblem();
  }
  const observed = indexRows(trace.cases);
  const oracle = indexRows(oracleDocument.data.cases);
  const referenceRows = indexRows(references.data.cases);
  if (
    oracle.size !== referenceRows.size ||
    [...observed.keys()].some((id) => !referenceRows.has(id))
  ) {
    return catalogProblem();
  }

  const matrix = {
    worth_exploring: zeroColumns(),
    maybe: zeroColumns(),
    skip: zeroColumns(),
  };
  const counts = zeroCounts();
  const usage = {
    input: { totalKnown: 0, unknownCalls: 0 },
    generation: { totalKnown: 0, unknownCalls: 0 },
    reasoning: { totalKnown: 0, unknownCalls: 0 },
  };
  const criticalLanguageEligibility = {
    raw: zeroSemanticCounts(),
    accepted: zeroSemanticCounts(),
  };
  let complete = true;
  let completedDecisions = 0;
  let scopeReviewable = 0;
  let falseScopeCompanion = 0;
  let reviewableDecisions = 0;
  let eligibleScripts = 0;
  let rawSkips = 0;
  let missingRawFromReviewableScripts = 0;
  let recognized = 0;
  let measured = 0;
  let schemaValid = 0;
  let schemaComplete = 0;
  let finalWorthExploring = 0;
  let referenceWorthExploring = 0;
  for (const reference of references.data.cases) {
    const opinion = oracle.get(reference.caseId);
    if (!opinion) {
      return catalogProblem();
    }
    const annotations = new Set(
      reference.kind === 'decision'
        ? reference.technical.map(({ id }) => id)
        : [],
    );
    if (
      opinion.claims.some(
        ({ annotationId }) =>
          annotationId !== null && !annotations.has(annotationId),
      )
    ) {
      return catalogProblem();
    }
    const row = observed.get(reference.caseId);
    const telemetry = row?.telemetry;
    const outcome =
      row?.kind === 'decision'
        ? row.decision.outcome
        : (row?.kind ?? 'missing');
    counts.validCases += 1;
    switch (outcome) {
      case 'worth_exploring':
      case 'maybe':
      case 'skip':
        counts.acceptedDecisions += 1;
        break;
      case 'professional_out_of_scope':
        counts.professionalRemovals += 1;
        break;
      default:
        counts[outcome] += 1;
        break;
    }
    const isFalseScope =
      row?.kind === 'professional_out_of_scope' &&
      (reference.kind === 'reference_reviewable' ||
        (reference.kind === 'decision' && reference.outcome !== 'skip'));
    if (isFalseScope) {
      counts.falseScopeExclusions += 1;
      if ('critical' in reference && reference.critical) {
        counts.criticalFalseScopeExclusions += 1;
      }
    }
    if (
      row?.kind === 'professional_out_of_scope' &&
      (reference.kind !== 'reference_out_of_scope' ||
        row.proof.rule !== reference.rule)
    ) {
      counts.unsupportedDefinitiveExclusions += 1;
    }
    if (row?.kind === 'decision' && outcome === 'skip') {
      if (row.decision.contractVersion === 1) {
        counts.unsupportedDefinitiveExclusions += Number(
          reference.kind !== 'decision' ||
            row.decision.hardConflict?.constraintId !==
              reference.expectedHardRuleId,
        );
      } else {
        const supportedByReference =
          reference.kind === 'reference_out_of_scope' ||
          (reference.kind === 'decision' && reference.outcome === 'skip');
        counts.unsupportedDefinitiveExclusions += Number(!supportedByReference);
      }
    }

    if (telemetry) {
      counts.modelCalls += telemetry.modelCalls;
      counts.scriptStarts += telemetry.scriptStarts;
      if (telemetry.scriptStarts === 1 && telemetry.rawOutcome === null) {
        counts.rawCategoriesMissing += 1;
      }
      if (telemetry.completion !== 'none') {
        schemaComplete += 1;
        schemaValid += Number(telemetry.completion === 'schema_valid');
      }
      if (telemetry.modelCalls > 0) {
        for (const key of usageKeySchema.options) {
          const value = telemetry.usage[key];
          if (value === null) {
            usage[key].unknownCalls += 1;
          } else {
            usage[key].totalKnown += value;
          }
        }
      }
    }

    const uniqueRecognized = scoreTechnical(counts, opinion, row);
    if ('critical' in reference && reference.critical) {
      scoreSemanticStage(
        criticalLanguageEligibility.raw,
        telemetry?.rawLanguages ?? [],
        telemetry?.rawEligibility ?? [],
        opinion,
      );
      if (row?.kind === 'decision') {
        scoreSemanticStage(
          criticalLanguageEligibility.accepted,
          row.decision.languages,
          row.decision.eligibility,
          opinion,
        );
      }
    }
    if (reference.kind === 'decision') {
      matrix[reference.outcome][outcome] += 1;
      counts.decisionReferenceCases += 1;
      if (outcome === 'worth_exploring') {
        finalWorthExploring += 1;
      }
      if (reference.outcome === 'worth_exploring') {
        referenceWorthExploring += 1;
      }
      if (row?.kind === 'decision') {
        completedDecisions += 1;
      } else {
        complete = false;
      }
      if (reference.outcome !== 'skip') {
        reviewableDecisions += 1;
        if (reference.critical && outcome === 'skip') {
          counts.criticalFalseSkips += 1;
        }
        if (telemetry?.scriptStarts === 1) {
          eligibleScripts += 1;
          rawSkips += Number(telemetry.rawOutcome === 'skip');
          missingRawFromReviewableScripts += Number(
            telemetry.rawOutcome === null,
          );
        }
      }
      if (reference.measureTechnical) {
        measured += reference.technical.length;
        recognized += uniqueRecognized;
      }
    } else {
      counts.scopeReferenceCases += 1;
      if (trace.schemaVersion === 2) {
        complete = complete && row?.kind === 'decision';
      } else if (reference.kind === 'reference_reviewable') {
        scopeReviewable += 1;
        falseScopeCompanion += Number(isFalseScope);
        complete = complete && row?.kind === 'decision';
      } else {
        complete =
          complete &&
          row?.kind === 'professional_out_of_scope' &&
          row.proof.rule === reference.rule;
      }
    }
  }

  counts.reviewableAfterScope = counts.validCases - counts.professionalRemovals;
  const { cohort, revision, profileIdentity, inputsHash, scriptsHash } = trace;
  return {
    kind: 'ok',
    value: {
      mode: 'offline_scripted',
      cohort,
      revision,
      profileIdentity,
      inputsHash,
      scriptsHash,
      labelsHash: hashIngestionJson(references.data),
      adjudicationHash: hashIngestionJson(oracleDocument.data),
      matrix,
      counts,
      usage,
      criticalLanguageEligibility,
      complete,
      metrics: {
        finalFalseSkip: ratio(
          matrix.worth_exploring.skip + matrix.maybe.skip,
          reviewableDecisions,
        ),
        worthExploringPrecision: ratio(
          matrix.worth_exploring.worth_exploring,
          finalWorthExploring,
        ),
        worthExploringRecall: ratio(
          matrix.worth_exploring.worth_exploring,
          referenceWorthExploring,
        ),
        rawFalseSkip: ratio(rawSkips, eligibleScripts),
        rawFalseSkipUpperBound: ratio(
          rawSkips + missingRawFromReviewableScripts,
          eligibleScripts,
        ),
        technicalRecognition: ratio(recognized, measured),
        completedResponseSchemaValidity: ratio(schemaValid, schemaComplete),
        falseProfessionalScopeExclusion: ratio(
          falseScopeCompanion,
          scopeReviewable,
        ),
        completionCoverage: ratio(
          completedDecisions,
          counts.decisionReferenceCases,
        ),
      },
    },
  };
}
