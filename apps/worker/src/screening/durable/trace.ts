import { screeningInstructionVersionV2 } from '@job-scout/agent';
import {
  completeScreeningCharge,
  emptyScreeningCharge,
  hashIngestionJson,
  retainedScreeningCharge,
  screeningAttemptSchema,
  screeningChargeSchema,
  screeningDecisionV2Schema,
  screeningMeterUnits,
  screeningMeterUnitSchema,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  screeningWorkIdentitySchema,
  type ScreeningMeterUnit,
} from '@job-scout/core';
import type { ScreeningAttempt, ScreeningWorkRow } from '@job-scout/firestore';
import { z } from 'zod';
import {
  evaluationAdjudicationSchema,
  evaluationLabelsSchema,
  type EvaluationAdjudicationV1,
  type EvaluationLabelsV1,
} from '../evaluation-catalog-contracts.ts';
import { scoreDurableProjection } from '../evaluation-scoring.ts';
import {
  durableCampaignDigest,
  durableManifestSchema,
  frozenAdjudication,
  frozenLabels,
} from './admission.ts';
import type {
  DurableOutcome,
  DurableScreeningManifest,
  DurableScreeningScore,
  DurableScreeningTrace,
  DurableScreeningTraceV3,
} from './contracts.ts';

const rowSchema = z.strictObject({
  identity: screeningWorkIdentitySchema,
  attempts: screeningAttemptSchema.array().max(4),
  accepted: screeningDecisionV2Schema.nullable(),
  nextEligibleAtMs: screeningQuotaTimeSchema.nullable(),
  quotaDeferred: z.literal(true).optional(),
});
const count = z.int().nonnegative().max(240);
const rawSchema = z.strictObject({
  worth_exploring: count,
  maybe: count,
  skip: count,
  unknown: count,
});
const traceSchema = z.strictObject({
  manifest: durableManifestSchema,
  instructionVersion: z.literal(screeningInstructionVersionV2),
  campaignId: screeningQuotaIdSchema,
  labelManifestDigest: screeningRequestDigestSchema,
  inputDigest: screeningRequestDigestSchema,
  revision: screeningQuotaIdSchema,
  model: z.literal('openai/gpt-oss-20b'),
  cases: rowSchema.array().max(60),
  metrics: z.strictObject({
    logicalCases: count,
    observedStarts: count,
    possibleStarts: count,
    additionalAttempts: count,
    accepted: count,
    incomplete: count,
    known: screeningChargeSchema,
    conservative: screeningChargeSchema,
    unrepresentableUsage: z
      .strictObject({
        known: screeningMeterUnitSchema.array().max(4),
        conservative: screeningMeterUnitSchema.array().max(4),
      })
      .optional(),
    firstRaw: rawSchema,
    outcomes: z.strictObject({
      accepted: count,
      pending: count,
      deferred: count,
      refused: count,
      unresolved: count,
      missing: count,
    }),
  }),
});

function possible(attempt: ScreeningAttempt) {
  return (
    attempt.state !== 'reserved' && attempt.settlement?.delivery !== 'unsent'
  );
}

function outcome(row: ScreeningWorkRow): Exclude<DurableOutcome, 'missing'> {
  if (row.accepted) {
    return 'accepted';
  }
  const last = row.attempts.at(-1)?.settlement?.kind;
  if (last === 'refused') {
    return 'refused';
  }
  if (
    row.quotaDeferred ||
    row.nextEligibleAtMs !== null ||
    last === 'rate_limited'
  ) {
    return 'deferred';
  }
  return row.attempts.length > 0 ? 'unresolved' : 'pending';
}

function addMeterTotals(
  total: Record<ScreeningMeterUnit, number>,
  unrepresentable: Set<ScreeningMeterUnit>,
  source:
    | Readonly<Partial<Record<ScreeningMeterUnit, number | undefined>>>
    | undefined,
  unknown: readonly ScreeningMeterUnit[] = [],
) {
  for (const unit of screeningMeterUnits) {
    if (unrepresentable.has(unit)) {
      continue;
    }
    const sum = total[unit] + (source?.[unit] ?? 0);
    if (!Number.isSafeInteger(sum) || unknown.includes(unit)) {
      unrepresentable.add(unit);
    } else {
      total[unit] = sum;
    }
  }
}

function aggregate(
  cases: readonly ScreeningWorkRow[],
): DurableScreeningTrace['metrics'] {
  const firstRaw = { worth_exploring: 0, maybe: 0, skip: 0, unknown: 0 };
  const outcomes: Record<DurableOutcome, number> = {
    accepted: 0,
    pending: 0,
    deferred: 0,
    refused: 0,
    unresolved: 0,
    missing: 60 - cases.length,
  };
  const known = { ...emptyScreeningCharge };
  const conservative = { ...emptyScreeningCharge };
  const unknownKnown = new Set<ScreeningMeterUnit>();
  const unknownConservative = new Set<ScreeningMeterUnit>();
  let observedStarts = 0;
  let possibleStarts = 0;
  let additionalAttempts = 0;
  for (const row of cases) {
    outcomes[outcome(row)] += 1;
    const sent = row.attempts.filter(possible);
    if (sent.length > 0) {
      firstRaw[sent[0]?.settlement?.rawOutcome ?? 'unknown'] += 1;
    }
    additionalAttempts += Math.max(0, sent.length - 1);
    for (const attempt of sent) {
      possibleStarts += 1;
      observedStarts += Number(attempt.settlement?.observedStart === true);
      const evidence =
        attempt.settlement?.usage ?? attempt.settlement?.partialUsage;
      if (evidence) {
        const verified = completeScreeningCharge(
          evidence,
          emptyScreeningCharge,
        );
        addMeterTotals(known, unknownKnown, verified);
        addMeterTotals(
          conservative,
          unknownConservative,
          attempt.settlement?.conservativeCharge ??
            retainedScreeningCharge(
              completeScreeningCharge(evidence, attempt.charge),
              verified,
            ),
        );
      } else {
        addMeterTotals(
          conservative,
          unknownConservative,
          attempt.settlement?.conservativeCharge ?? attempt.charge,
          attempt.settlement?.metering?.unrepresentable,
        );
      }
    }
  }
  return {
    logicalCases: 60,
    observedStarts,
    possibleStarts,
    additionalAttempts,
    accepted: outcomes.accepted,
    incomplete: 60 - outcomes.accepted,
    known,
    conservative,
    ...(unknownKnown.size || unknownConservative.size
      ? {
          unrepresentableUsage: {
            known: [...unknownKnown],
            conservative: [...unknownConservative],
          },
        }
      : {}),
    outcomes,
    firstRaw,
  };
}

export function buildDurableTrace(
  manifest: DurableScreeningManifest,
  revision: string,
  cases: readonly ScreeningWorkRow[],
): DurableScreeningTrace {
  return {
    manifest,
    instructionVersion: screeningInstructionVersionV2,
    campaignId: manifest.campaignId,
    labelManifestDigest: manifest.labelManifestDigest,
    inputDigest: manifest.inputDigest,
    model: 'openai/gpt-oss-20b',
    revision,
    cases,
    metrics: aggregate(cases),
  };
}

export function aggregateDurableV3(trace: DurableScreeningTraceV3) {
  const outcomes: Record<DurableOutcome, number> = {
    accepted: 0,
    pending: 0,
    deferred: 0,
    refused: 0,
    unresolved: 0,
    missing: 0,
  };
  for (const { disposition } of trace.cases) {
    outcomes[disposition] += 1;
  }
  const fields = [
    'reservation',
    'exact',
    'lowerBound',
    'effectiveDebit',
    'uncertainLiability',
  ] as const;
  const totals = fields.map((field) => ({
    field,
    amounts: { ...emptyScreeningCharge },
    unknown: new Set<ScreeningMeterUnit>(),
  }));
  const seen = new Set<string>();
  let observedStarts = 0;
  let possibleStarts = 0;
  let completedResponses = 0;
  for (const attempt of trace.attempts) {
    if (seen.has(attempt.identity.attemptId)) {
      continue;
    }
    seen.add(attempt.identity.attemptId);
    const { receipt } = attempt;
    observedStarts += Number(receipt?.observedStart === true);
    possibleStarts += Number(
      attempt.state === 'authorized' ||
        (receipt !== undefined && receipt.delivery !== 'unsent'),
    );
    completedResponses += Number(receipt?.completion === 'evidenced');
    const settlement = attempt.metering;
    for (const { field, amounts, unknown } of totals) {
      const source =
        field === 'reservation' ? attempt.charge : settlement?.[field];
      addMeterTotals(
        amounts,
        unknown,
        source,
        field === 'reservation' ? [] : settlement?.unrepresentable,
      );
    }
  }
  const amounts = Object.fromEntries(
    totals.map(({ field, amounts, unknown }) => [
      field,
      Object.fromEntries(
        screeningMeterUnits.map((unit) => [
          unit,
          unknown.has(unit) ? null : amounts[unit],
        ]),
      ),
    ]),
  );
  return {
    logicalCases: trace.cases.length,
    observedStarts,
    possibleStarts,
    completedResponses,
    accepted: outcomes.accepted,
    incomplete: trace.cases.length - outcomes.accepted,
    outcomes,
    metering: amounts,
  };
}

const scoreColumns = {
  pending: 'pending',
  deferred: 'deferred',
  refused: 'refused',
  unresolved: 'failed',
} as const;

export function scoreDurableTrace(
  trace: DurableScreeningTrace,
  labels: EvaluationLabelsV1,
  adjudication: EvaluationAdjudicationV1,
): DurableScreeningScore {
  const rejected = {
    kind: 'refused',
    reason: 'invalid_reference_or_trace',
  } as const;
  const parsed = traceSchema.safeParse(trace);
  const references = evaluationLabelsSchema.safeParse(labels);
  const oracle = evaluationAdjudicationSchema.safeParse(adjudication);
  if (
    !parsed.success ||
    !references.success ||
    !oracle.success ||
    parsed.data.campaignId !== parsed.data.manifest.campaignId ||
    parsed.data.inputDigest !== parsed.data.manifest.inputDigest ||
    parsed.data.labelManifestDigest !==
      parsed.data.manifest.labelManifestDigest ||
    parsed.data.labelManifestDigest !== frozenLabels ||
    hashIngestionJson(references.data) !== parsed.data.labelManifestDigest ||
    hashIngestionJson(oracle.data) !== frozenAdjudication ||
    references.data.revision !== parsed.data.revision ||
    hashIngestionJson(aggregate(parsed.data.cases)) !==
      hashIngestionJson(parsed.data.metrics)
  ) {
    return rejected;
  }
  const byId = new Map(
    parsed.data.cases.map((row) => [row.identity.caseId, row]),
  );
  const selected = references.data.cases.flatMap(({ caseId }) => {
    const row = byId.get(caseId);
    return row ? [{ caseId, row }] : [];
  });
  if (byId.size !== selected.length || byId.size !== parsed.data.cases.length) {
    return rejected;
  }
  let validatedResponses = 0;
  const campaign = durableCampaignDigest(
    parsed.data.manifest,
    parsed.data.instructionVersion,
  );
  const projection = [];
  for (const { caseId, row } of selected) {
    const accepted = row.attempts.filter(
      ({ settlement }) => settlement?.kind === 'accepted',
    );
    const decision = row.accepted;
    const acceptedReceipt = accepted[0]?.settlement;
    if (
      row.identity.campaignId !== parsed.data.campaignId ||
      row.identity.campaignDigest !== campaign ||
      accepted.length !== Number(decision !== null) ||
      (decision !== null &&
        (acceptedReceipt?.kind !== 'accepted' ||
          hashIngestionJson(acceptedReceipt.decision) !==
            hashIngestionJson(decision))) ||
      row.attempts.some(
        (attempt, index) =>
          attempt.ordinal !== index + 1 ||
          (attempt.state === 'settled') !==
            (attempt.settlement !== undefined) ||
          (attempt.state !== 'settled' && index !== row.attempts.length - 1) ||
          (attempt.settlement?.delivery === 'unsent' &&
            (attempt.settlement.observedStart === true ||
              attempt.settlement.usage !== null ||
              attempt.settlement.partialUsage !== undefined)),
      ) ||
      (decision &&
        hashIngestionJson(decision.basis) !==
          hashIngestionJson(row.identity.basis))
    ) {
      return rejected;
    }
    validatedResponses += row.attempts.filter(
      ({ settlement }) =>
        settlement?.validatedResponse ?? settlement?.kind === 'accepted',
    ).length;
    const initial = row.attempts.find(possible);
    const state = outcome(row);
    const column =
      state === 'accepted' ? decision?.outcome : scoreColumns[state];
    if (!column) {
      return rejected;
    }
    projection.push({
      caseId,
      outcome: column,
      decision,
      ...(initial
        ? { first: { outcome: initial.settlement?.rawOutcome ?? null } }
        : {}),
    });
  }
  const quality = scoreDurableProjection(
    projection,
    references.data,
    oracle.data,
  );
  if (!quality) {
    return rejected;
  }
  const { firstRaw: raw, accepted } = parsed.data.metrics;
  return {
    kind: 'scored',
    raw,
    rawDenominator: Object.values(raw).reduce((sum, value) => sum + value, 0),
    validatedResponses,
    accepted,
    quality,
  };
}
