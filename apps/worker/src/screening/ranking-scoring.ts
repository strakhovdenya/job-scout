import {
  rankingResultSchema,
  rankingDecisionsRawScoreSchema,
  rankingDecisionsResultSchema,
  rankingDecisionsVersion,
  rankingScoreSchema,
  screeningHash,
  screeningQuotaIdSchema,
} from '@job-scout/core';
import { z } from 'zod';

const id = screeningQuotaIdSchema;
const provenance = {
  schemaVersion: z.literal('ranking-v1'),
  campaignDigest: screeningHash,
  configurationDigest: screeningHash,
};
const witness = {
  caseId: id,
  attemptId: id,
  responseSha256: screeningHash.nullable(),
};
const attemptSchema = z.object({
  ...witness,
  state: z
    .enum(['reserved', 'authorized', 'settled', 'abandoned', 'uncertain'])
    .optional(),
  receipt: z
    .object({
      observedStart: z.boolean(),
      delivery: z.enum(['unsent', 'possible', 'responded']),
      completion: z.enum(['evidenced', 'unproven']),
      disposition: z.enum([
        'completed',
        'generation_failed',
        'unproven_completion',
        'cleanup_failed',
        'refused',
        'timeout',
        'transport_failure',
        'unsent',
      ]),
      terminal: z.enum(['verified', 'unproven']).optional(),
      status: z.int().optional(),
      code: z.literal('json_validate_failed').optional(),
    })
    .nullable(),
  observation: z
    .object({
      expectedId: z.literal('p1'),
      attributable: z.boolean(),
      rawScore: rankingScoreSchema.nullable(),
      disposition: z.enum(['valid', 'invalid_response']),
      result: rankingResultSchema.nullable(),
    })
    .nullable(),
});
const traceSchema = z.object({
  ...provenance,
  attempts: attemptSchema.array().max(480),
  cases: z
    .object({
      caseId: id,
      disposition: z.enum([
        'ranked',
        'pending',
        'deferred',
        'failed',
        'refused',
        'missing',
        'unranked',
      ]),
      firstAttemptId: id.nullable(),
      acceptedAttemptId: id.nullable(),
    })
    .array()
    .max(120),
});
const stratum = z.enum(['worth_exploring', 'maybe', 'skip']);
const referenceSchema = z.object({
  ...provenance,
  cases: z
    .object({
      caseId: id,
      stratum,
      criticalLow: z.boolean(),
      requirements: id.array().max(128),
    })
    .array()
    .max(120),
  pairs: z.object({ higher: id, lower: id, group: id }).array().max(7_140),
});
const reviewSchema = z.object({
  ...witness,
  stage: z.enum(['first', 'final']),
  supportedReason: z.boolean(),
  unsupportedExclusion: z.boolean(),
  criticalViolation: z.boolean(),
  requirements: z.object({ id, supported: z.boolean() }).array().max(128),
});
const adjudicationSchema = z.object({
  ...provenance,
  observations: reviewSchema.array().max(480),
});
type HistoricalAttempt = z.infer<typeof attemptSchema>;
type Attempt = Omit<HistoricalAttempt, 'observation' | 'receipt'> & {
  attributableResponse?: boolean;
  observation:
    | (Omit<NonNullable<HistoricalAttempt['observation']>, 'result'> & {
        result: { score: number } | null;
      })
    | null;
  receipt:
    | (Omit<NonNullable<HistoricalAttempt['receipt']>, 'disposition'> & {
        disposition:
          | NonNullable<HistoricalAttempt['receipt']>['disposition']
          | 'provider_rejection';
      })
    | null;
};
type Review = z.infer<typeof reviewSchema>;
type Trace = Omit<z.infer<typeof traceSchema>, 'attempts' | 'schemaVersion'> & {
  attempts: Attempt[];
};
type Reference = z.infer<typeof referenceSchema>;
type Adjudication = z.infer<typeof adjudicationSchema>;

function unique<T>(items: readonly T[], keyOf: (item: T) => string) {
  const found = new Map<string, T>();
  const duplicates = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (found.has(key)) {
      duplicates.add(key);
    }
    found.set(key, item);
  }
  for (const key of duplicates) {
    found.delete(key);
  }
  return found;
}

function ratio(numerator: number, denominator: number) {
  return {
    numerator,
    denominator,
    ratio: denominator > 0 ? numerator / denominator : null,
  };
}

function minimum(numerator: number, denominator: number, required: number) {
  const result = ratio(numerator, denominator);
  return { ...result, pass: result.ratio !== null && result.ratio >= required };
}

function falseLow(numerator: number, denominator: number) {
  const result = ratio(numerator, denominator);
  return { ...result, pass: result.ratio !== null && result.ratio <= 0.05 };
}

function scoreOf(attempt: Attempt | undefined) {
  return attempt?.observation?.attributable
    ? attempt.observation.rawScore
    : null;
}

function structurallyValid(attempt: Attempt) {
  return (
    attempt.observation?.disposition === 'valid' && scoreOf(attempt) !== null
  );
}

function acceptedScore(attempt: Attempt | undefined) {
  if (!attempt?.observation?.result || !attempt.receipt) {
    return null;
  }
  const { result } = attempt.observation;
  if (
    result.score !== scoreOf(attempt) ||
    !structurallyValid(attempt) ||
    attempt.receipt.delivery !== 'responded' ||
    attempt.receipt.completion !== 'evidenced' ||
    attempt.receipt.disposition !== 'completed' ||
    attempt.receipt.terminal !== 'verified' ||
    !attempt.responseSha256
  ) {
    return null;
  }
  return result.score;
}

function bindingKey({
  caseId,
  attemptId,
}: Pick<Attempt, 'caseId' | 'attemptId'>): string {
  return JSON.stringify([caseId, attemptId]);
}

function reviewKey(review: Pick<Review, 'stage' | 'caseId' | 'attemptId'>) {
  return JSON.stringify([review.stage, bindingKey(review)]);
}

function reviewFor(
  attempt: Attempt | undefined,
  stage: Review['stage'],
  reviews: Map<string, Review>,
) {
  if (!attempt?.responseSha256 || !attempt.observation?.attributable) {
    return undefined;
  }
  return witnessedReview(attempt, stage, reviews);
}

function witnessedReview(
  attempt: Attempt,
  stage: Review['stage'],
  reviews: Map<string, Review>,
) {
  const review = reviews.get(reviewKey({ ...attempt, stage }));
  return attempt.responseSha256 &&
    review?.responseSha256 === attempt.responseSha256
    ? review
    : undefined;
}

function supportedRequirements(
  requirements: readonly string[],
  review: Review | undefined,
) {
  const evidence = unique(review?.requirements ?? [], ({ id }) => id);
  return requirements.filter(
    (requirement) => evidence.get(requirement)?.supported,
  ).length;
}

function distribution(score: number): 'low' | 'middle' | 'high' {
  if (score < 50) {
    return 'low';
  }
  return score >= 75 ? 'high' : 'middle';
}

function physicalMetrics(attempts: readonly Attempt[]) {
  let completed = 0;
  let uncertain = 0;
  let valid = 0;
  let refused = 0;
  let unproven = 0;
  let timeout = 0;
  let transportFailure = 0;
  for (const attempt of attempts) {
    const { receipt } = attempt;
    if (!receipt) {
      uncertain += 1;
      unproven += 1;
      continue;
    }
    if (receipt.disposition === 'refused') {
      refused += 1;
      continue;
    }
    if (
      receipt.completion === 'evidenced' &&
      receipt.delivery === 'responded' &&
      (receipt.disposition === 'completed' ||
        receipt.disposition === 'cleanup_failed' ||
        (receipt.disposition === 'generation_failed' &&
          receipt.status === 400 &&
          receipt.code === 'json_validate_failed'))
    ) {
      completed += 1;
      if (
        receipt.disposition !== 'generation_failed' &&
        structurallyValid(attempt)
      ) {
        valid += 1;
      }
      continue;
    }
    uncertain += 1;
    if (receipt.disposition === 'unproven_completion') {
      unproven += 1;
    }
    if (receipt.disposition === 'timeout') {
      timeout += 1;
    }
    if (receipt.disposition === 'transport_failure') {
      transportFailure += 1;
    }
  }
  const observed = minimum(valid, completed, 0.98);
  const conservative = minimum(valid, completed + uncertain, 0.98);
  let disposition = 'failed';
  if (observed.pass) {
    disposition = conservative.pass ? 'passed' : 'inconclusive';
  }
  return {
    ...ratio(valid, completed),
    disposition,
    conservative,
    refused,
    unproven,
    timeout,
    transportFailure,
  };
}

function pairMetrics(
  pairs: Reference['pairs'],
  scores: ReadonlyMap<string, number>,
  reportOutcomes: boolean,
) {
  const groups = new Map<string, { numerator: number; denominator: number }>();
  const outcomes = new Map<
    string,
    { tied: number; inverted: number; unresolved: number }
  >();
  let agreements = 0;
  for (const { higher, lower, group } of pairs) {
    const high = scores.get(higher);
    const low = scores.get(lower);
    const agreed = high !== undefined && low !== undefined && high > low;
    const counts = groups.get(group) ?? { numerator: 0, denominator: 0 };
    counts.denominator += 1;
    if (agreed) {
      counts.numerator += 1;
      agreements += 1;
    } else if (reportOutcomes) {
      const failures = outcomes.get(group) ?? {
        tied: 0,
        inverted: 0,
        unresolved: 0,
      };
      if (high === undefined || low === undefined) {
        failures.unresolved += 1;
      } else if (high === low) {
        failures.tied += 1;
      } else {
        failures.inverted += 1;
      }
      outcomes.set(group, failures);
    }
    groups.set(group, counts);
  }
  return {
    ...minimum(agreements, pairs.length, 0.85),
    groups: Object.fromEntries(groups),
    ...(reportOutcomes
      ? { outcomesByGroup: Object.fromEntries(outcomes) }
      : {}),
  };
}

function score(
  trace: Trace,
  reference: Omit<Reference, 'schemaVersion'>,
  adjudication: Omit<Adjudication, 'schemaVersion'>,
  decisions = false,
) {
  const cases = unique(trace.cases, ({ caseId }) => caseId);
  const attempts = trace.attempts.filter(({ receipt, state }) => {
    if (receipt) {
      return receipt.observedStart || receipt.delivery !== 'unsent';
    }
    return (
      state === 'authorized' || state === 'uncertain' || state === 'settled'
    );
  });
  const attemptsByCase = new Map<string, Attempt[]>();
  for (const attempt of attempts) {
    const existing = attemptsByCase.get(attempt.caseId) ?? [];
    existing.push(attempt);
    attemptsByCase.set(attempt.caseId, existing);
  }
  const reviews = unique(adjudication.observations, reviewKey);
  const finalScores = new Map<string, number>();
  const scoreDistribution = { low: 0, middle: 0, high: 0 };
  const strata: Record<z.infer<typeof stratum>, Record<string, number>> = {
    worth_exploring: { ...scoreDistribution },
    maybe: { ...scoreDistribution },
    skip: { ...scoreDistribution },
  };
  const criticalLows: string[] = [];
  const undispatched: string[] = [];
  const criticalViolations: Review[] = [];
  const unsupportedExclusions: Review[] = [];
  const lowRationales: {
    caseId: string;
    attemptId: string;
    stage: Review['stage'];
    supported: boolean;
  }[] = [];
  let reviewable = 0;
  let finalLows = 0;
  let expectedHigh = 0;
  let trueHigh = 0;
  let dispatchedReviewable = 0;
  let firstLows = 0;
  let missingFirst = 0;
  let requirements = 0;
  let firstTechnical = 0;
  let finalTechnical = 0;
  let finalReasons = 0;
  for (const referenceCase of reference.cases) {
    const { caseId, stratum: group } = referenceCase;
    const subject = cases.get(caseId);
    const history = attemptsByCase.get(caseId) ?? [];
    const original = history[0];
    const first =
      original?.attemptId === subject?.firstAttemptId ? original : undefined;
    const accepted = history.find(
      ({ attemptId }) =>
        subject?.disposition === 'ranked' &&
        subject.acceptedAttemptId === attemptId,
    );
    const finalScore = acceptedScore(accepted);
    const firstScore = scoreOf(first);
    const firstReview = reviewFor(first, 'first', reviews);
    const finalReview = reviewFor(
      finalScore === null ? undefined : accepted,
      'final',
      reviews,
    );

    if (group !== 'skip') {
      reviewable += 1;
      if (history.length > 0) {
        dispatchedReviewable += 1;
        if (firstScore === null) {
          missingFirst += 1;
        } else if (firstScore < 50) {
          firstLows += 1;
        }
      } else {
        undispatched.push(caseId);
      }
      if (finalScore !== null && finalScore < 50) {
        finalLows += 1;
        if (referenceCase.criticalLow) {
          criticalLows.push(caseId);
        }
      }
    }
    if (group === 'worth_exploring') {
      expectedHigh += 1;
      if (finalScore !== null && finalScore >= 75) {
        trueHigh += 1;
      }
    }
    let column: string = subject?.disposition ?? 'missing';
    if (finalScore !== null) {
      finalScores.set(caseId, finalScore);
      const band = distribution(finalScore);
      scoreDistribution[band] += 1;
      column = band;
    } else if (column === 'ranked') {
      column = 'failed';
    }
    strata[group][column] = (strata[group][column] ?? 0) + 1;
    requirements += referenceCase.requirements.length;
    firstTechnical += supportedRequirements(
      referenceCase.requirements,
      firstReview,
    );
    finalTechnical += supportedRequirements(
      referenceCase.requirements,
      finalReview,
    );
    if (finalReview?.supportedReason) {
      finalReasons += 1;
    }
    for (const [stage, attempt, value, review] of [
      ['first', first, firstScore, firstReview],
      ['final', accepted, finalScore, finalReview],
    ] as const) {
      const factualReview = attempt?.attributableResponse
        ? witnessedReview(attempt, stage, reviews)
        : review;
      if (factualReview?.criticalViolation) {
        criticalViolations.push(factualReview);
      }
      if (factualReview?.unsupportedExclusion) {
        unsupportedExclusions.push(factualReview);
      }
      if (attempt && value !== null && value < 50) {
        lowRationales.push({
          caseId,
          attemptId: attempt.attemptId,
          stage,
          supported: review?.supportedReason ?? false,
        });
      }
    }
  }
  return {
    kind: 'scored' as const,
    metrics: {
      finalCompleteness: minimum(finalScores.size, reference.cases.length, 1),
      finalFalseLow: falseLow(finalLows, reviewable),
      criticalLows,
      highPriorityRecall: minimum(trueHigh, expectedHigh, 0.8),
      highPriorityPrecision: minimum(trueHigh, scoreDistribution.high, 0.8),
      pairAgreement: pairMetrics(reference.pairs, finalScores, decisions),
      firstFalseLow: {
        raw: ratio(firstLows, dispatchedReviewable),
        conservative: falseLow(firstLows + missingFirst, dispatchedReviewable),
        undispatched,
      },
      technical: {
        first: minimum(firstTechnical, requirements, 0.9),
        final: minimum(finalTechnical, requirements, 0.9),
      },
      supportedFinalReasons: minimum(finalReasons, reference.cases.length, 0.9),
      scoreDistribution,
      strata,
      physicalStructure: physicalMetrics(attempts),
      attempts: {
        physical: attempts.length,
        retries: attempts.length - attemptsByCase.size,
        attributableScores: attempts.filter(
          (attempt) => scoreOf(attempt) !== null,
        ).length,
        validated: attempts.filter(structurallyValid).length,
        acceptedCases: finalScores.size,
      },
      criticalViolations,
      unsupportedExclusions,
      lowRationales,
      ...(decisions ? { surfacedUnranked: cases.size - finalScores.size } : {}),
    },
  };
}

export function scoreRankingEvaluationV1(
  trace: unknown,
  reference: unknown,
  adjudication: unknown,
) {
  const actual = traceSchema.safeParse(trace);
  const design = referenceSchema.safeParse(reference);
  const reviews = adjudicationSchema.safeParse(adjudication);
  if (
    !actual.success ||
    !design.success ||
    !reviews.success ||
    new Set(actual.data.attempts.map(({ attemptId }) => attemptId)).size !==
      actual.data.attempts.length ||
    [design.data, reviews.data].some(
      ({ campaignDigest, configurationDigest }) =>
        actual.data.campaignDigest !== campaignDigest ||
        actual.data.configurationDigest !== configurationDigest,
    ) ||
    unique(design.data.cases, ({ caseId }) => caseId).size !==
      design.data.cases.length
  ) {
    return { kind: 'refused' as const };
  }
  return score(actual.data, design.data, reviews.data);
}

const decisionsVersion = z.literal(rankingDecisionsVersion);
const decisionsTrace = traceSchema.extend({
  schemaVersion: decisionsVersion,
  attempts: attemptSchema
    .extend({
      receipt: attemptSchema.shape.receipt
        .unwrap()
        .extend({
          envelope: z.enum(['attributable', 'unsafe']).nullable().optional(),
          receiptDigest: screeningHash.optional(),
          disposition: attemptSchema.shape.receipt
            .unwrap()
            .shape.disposition.or(z.literal('provider_rejection')),
        })
        .nullable(),
      observation: attemptSchema.shape.observation
        .unwrap()
        .extend({
          rawScore: rankingDecisionsRawScoreSchema.nullable(),
          result: rankingDecisionsResultSchema.nullable(),
        })
        .nullable(),
    })
    .array()
    .max(480),
  cases: traceSchema.shape.cases.element
    .extend({
      reason: z.string().max(64).optional(),
    })
    .array()
    .max(120),
});
const decisionsReference = referenceSchema.extend({
  schemaVersion: decisionsVersion,
});
const decisionsReviews = adjudicationSchema.extend({
  schemaVersion: decisionsVersion,
});

export function scoreRankingDecisionsEvaluationV1(
  trace: unknown,
  reference: unknown,
  adjudication: unknown,
) {
  const actual = decisionsTrace.safeParse(trace);
  const design = decisionsReference.safeParse(reference);
  const reviews = decisionsReviews.safeParse(adjudication);
  if (
    !actual.success ||
    !design.success ||
    !reviews.success ||
    [design.data, reviews.data].some(
      ({ campaignDigest, configurationDigest }) =>
        actual.data.campaignDigest !== campaignDigest ||
        actual.data.configurationDigest !== configurationDigest,
    )
  ) {
    return { kind: 'refused' } as const;
  }
  const registered = unique(design.data.cases, ({ caseId }) => caseId);
  if (registered.size !== design.data.cases.length) {
    return { kind: 'refused' } as const;
  }
  const subjects = unique(actual.data.cases, ({ caseId }) => caseId);
  const attempts = [];
  for (const attempt of unique(
    actual.data.attempts,
    ({ attemptId }) => attemptId,
  ).values()) {
    if (!registered.has(attempt.caseId) || !subjects.has(attempt.caseId)) {
      continue;
    }
    const item = attempt.observation;
    let observation: Attempt['observation'] = null;
    if (item) {
      const attributed =
        item.attributable &&
        item.rawScore !== null &&
        attempt.responseSha256 !== null &&
        attempt.receipt?.delivery === 'responded' &&
        attempt.receipt.completion === 'evidenced' &&
        attempt.receipt.envelope !== 'unsafe' &&
        (attempt.receipt.receiptDigest === undefined ||
          attempt.receipt.receiptDigest === attempt.responseSha256);
      observation = {
        ...item,
        attributable: attributed,
        rawScore: item.rawScore === null ? null : item.rawScore * 20,
        result: item.result ? { score: item.result.priority } : null,
      };
    }
    const receipt = attempt.receipt;
    const attributableResponse =
      !!receipt &&
      receipt.observedStart &&
      receipt.delivery === 'responded' &&
      receipt.completion === 'evidenced' &&
      receipt.envelope === 'attributable' &&
      receipt.receiptDigest === attempt.responseSha256;
    attempts.push({ ...attempt, observation, attributableResponse });
  }
  const cases = actual.data.cases
    .filter(({ caseId }) => registered.has(caseId))
    .map((subject) => {
      if (subject.disposition !== 'unranked') {
        return subject;
      }
      let disposition: 'pending' | 'deferred' | 'refused' | 'failed' = 'failed';
      switch (subject.reason) {
        case 'pending':
        case 'deferred':
        case 'refused':
          disposition = subject.reason;
          break;
      }
      return { ...subject, disposition };
    });
  return score(
    { ...actual.data, attempts, cases },
    design.data,
    reviews.data,
    true,
  );
}
