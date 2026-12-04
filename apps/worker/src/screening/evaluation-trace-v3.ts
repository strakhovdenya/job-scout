import {
  canonicalIngestionJson,
  screeningBasisIdentitySchema,
  screeningCriticalClaimV3Schema,
  screeningId,
  screeningOutcomeSchema,
  screeningProblemSchema,
  screeningTechnicalClaimV3Schema,
} from '@job-scout/core';
import { z } from 'zod';
import {
  caseRows,
  cohortSchema,
  plainDocument,
} from './evaluation-catalog-contracts.ts';
import type {
  EvaluationAttemptV3,
  EvaluationTraceV3,
} from './evaluation-contracts-v3.ts';

const localId = z.enum(['p1', 'p2']);
const finalColumn = z.enum([
  'worth_exploring',
  'maybe',
  'skip',
  'pending',
  'deferred',
  'failed',
  'refused',
  'missing',
]);
const disposition = z.enum([
  'completed',
  'generation_failed',
  'unproven_completion',
  'refused',
  'timeout',
  'transport_failure',
]);
export const generationEvidenceSchemaV3 = z.strictObject({
  kind: z.literal('evidenced_generation_failure'),
  status: z.literal(400),
  code: z.literal('json_validate_failed'),
});
const factualEvidence = z
  .array(
    z.discriminatedUnion('disposition', [
      z.strictObject({ disposition: z.literal('unavailable') }),
      z.strictObject({
        disposition: z.literal(['verified', 'unsupported']),
        claim: screeningCriticalClaimV3Schema,
      }),
    ]),
  )
  .max(16);
const rawTechnical = z
  .array(
    z.strictObject({
      claim: screeningTechnicalClaimV3Schema,
      disposition: z.enum(['grounded', 'unsupported']),
    }),
  )
  .max(16)
  .optional();

// The scorer reads this projection of the decision. Reasons and source facts remain on the execution trace.
const decisionFields = z.object({
  id: localId,
  basis: screeningBasisIdentitySchema,
  contractVersion: z.literal(3),
  verifierVersion: z.string().min(1).max(64),
  outcome: screeningOutcomeSchema,
  links: z
    .array(
      z.object({
        relation: z.enum([
          'supports',
          'transfers',
          'gap',
          'uncertain',
          'conflicts',
        ]),
      }),
    )
    .min(1)
    .max(2),
  critical: z
    .array(
      z.preprocess((value) => {
        if (
          typeof value === 'object' &&
          value !== null &&
          'level' in value &&
          value.level === null
        ) {
          return { ...value, level: '' };
        }
        return value;
      }, screeningCriticalClaimV3Schema),
    )
    .max(16),
  technical: z.array(screeningTechnicalClaimV3Schema).max(16),
  sourceFacts: z
    .array(
      z.object({
        kind: z.string().max(64),
        segmentId: z.string().max(64),
        value: z.json(),
      }),
    )
    .max(7),
  technicalEvidence: z
    .array(
      z.strictObject({
        ref: z.string().max(64),
        quote: z
          .string()
          .min(1)
          .refine((value) => Buffer.byteLength(value, 'utf8') <= 256),
      }),
    )
    .max(12),
});
const participantSchema = z.strictObject({
  caseId: screeningId,
  id: localId,
  admittedBasis: screeningBasisIdentitySchema,
  present: z.boolean(),
  structuralValid: z.boolean(),
  rawOutcome: screeningOutcomeSchema.nullable(),
  validation: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('ok'),
        structuralValid: z.literal(true),
        factualEvidence,
        rawTechnical,
        value: decisionFields,
      }),
      z.strictObject({
        kind: z.literal('unresolved'),
        structuralValid: z.boolean(),
        factualEvidence,
        rawTechnical,
        problem: screeningProblemSchema,
      }),
    ])
    .nullable(),
  factualEvidence,
});
const attemptSchema = z.strictObject({
  attemptId: screeningId,
  disposition,
  completion: z.enum(['evidenced', 'unproven']),
  envelope: z.enum(['attributable', 'unsafe']).nullable(),
  generationEvidence: generationEvidenceSchemaV3.optional(),
  participants: caseRows(participantSchema).min(1).max(2),
});
const traceSchema = plainDocument(
  z.strictObject({
    schemaVersion: z.literal(3),
    mode: z.literal('offline_scripted'),
    cohort: cohortSchema,
    revision: screeningId,
    cases: caseRows(
      z.strictObject({ caseId: screeningId, disposition: finalColumn }),
    ),
    attempts: z.array(attemptSchema).max(120),
  }),
);

type CheckedTrace = z.infer<typeof traceSchema>;
export type CheckedAttemptV3 = CheckedTrace['attempts'][number];
export type CheckedParticipantV3 = CheckedAttemptV3['participants'][number];

export function participantColumnV3(
  attempt: Pick<EvaluationAttemptV3, 'disposition' | 'envelope'>,
  participant: Pick<CheckedParticipantV3, 'present'> & {
    readonly validation:
      | {
          readonly kind: 'ok';
          readonly value: { readonly outcome: ScreeningOutcome };
        }
      | { readonly kind: 'unresolved' }
      | null;
  },
): EvaluationTraceV3['cases'][number]['disposition'] {
  if (participant.validation?.kind === 'ok') {
    return participant.validation.value.outcome;
  }
  if (attempt.disposition === 'refused') {
    return 'refused';
  }
  if (attempt.envelope === 'attributable' && !participant.present) {
    return 'missing';
  }
  return 'failed';
}

type ScreeningOutcome = z.infer<typeof screeningOutcomeSchema>;

function participantIsConsistent(
  row: CheckedParticipantV3,
  attempt: CheckedAttemptV3,
  index: number,
): boolean {
  if (row.id !== 'p' + String(index + 1)) {
    return false;
  }
  if (!row.present) {
    return (
      !row.structuralValid &&
      row.rawOutcome === null &&
      row.validation === null &&
      !row.factualEvidence.length
    );
  }
  if (
    attempt.envelope !== 'attributable' ||
    row.structuralValid !== row.validation?.structuralValid ||
    (row.structuralValid && row.rawOutcome === null) ||
    canonicalIngestionJson(row.factualEvidence) !==
      canonicalIngestionJson(row.validation.factualEvidence)
  ) {
    return false;
  }
  if (row.validation.kind === 'unresolved') {
    return true;
  }
  const decision = row.validation.value;
  const verified = row.factualEvidence.flatMap((entry) =>
    entry.disposition === 'verified' ? [entry.claim] : [],
  );
  const groundedTechnical = (row.validation.rawTechnical ?? []).flatMap(
    (entry) => (entry.disposition === 'grounded' ? [entry.claim] : []),
  );
  return (
    decision.id === row.id &&
    decision.outcome === row.rawOutcome &&
    canonicalIngestionJson(decision.basis) ===
      canonicalIngestionJson(row.admittedBasis) &&
    canonicalIngestionJson(decision.critical) ===
      canonicalIngestionJson(verified) &&
    canonicalIngestionJson(decision.technical) ===
      canonicalIngestionJson(groundedTechnical)
  );
}

function attemptIsConsistent(attempt: CheckedAttemptV3): boolean {
  const evidenced =
    attempt.disposition === 'completed' ||
    attempt.disposition === 'generation_failed';
  return (
    (attempt.completion === 'evidenced') === evidenced &&
    (attempt.generationEvidence !== undefined) ===
      (attempt.disposition === 'generation_failed') &&
    (attempt.envelope === null || attempt.disposition === 'completed') &&
    attempt.participants.every((row, index) =>
      participantIsConsistent(row, attempt, index),
    )
  );
}

export function checkedEvaluationTraceV3(
  trace: unknown,
): CheckedTrace | undefined {
  const checked = traceSchema.safeParse(trace);
  if (!checked.success) {
    return undefined;
  }
  const parsed = checked.data;
  const cases = new Set(parsed.cases.map(({ caseId }) => caseId));
  const attempts = new Set<string>();
  const basisByCase = new Map<string, string>();
  const caseByRecord = new Map<string, string>();
  const finalByCase = new Map<
    string,
    EvaluationTraceV3['cases'][number]['disposition']
  >();
  let requestProfile: string | undefined;
  for (const attempt of parsed.attempts) {
    if (attempts.has(attempt.attemptId) || !attemptIsConsistent(attempt)) {
      return undefined;
    }
    attempts.add(attempt.attemptId);
    for (const row of attempt.participants) {
      const basis = canonicalIngestionJson(row.admittedBasis);
      const profile = canonicalIngestionJson(row.admittedBasis.profile);
      const priorBasis = basisByCase.get(row.caseId);
      const priorCase = caseByRecord.get(row.admittedBasis.recordId);
      if (
        !cases.has(row.caseId) ||
        (priorBasis !== undefined && priorBasis !== basis) ||
        (priorCase !== undefined && priorCase !== row.caseId) ||
        (requestProfile !== undefined && requestProfile !== profile)
      ) {
        return undefined;
      }
      requestProfile = profile;
      basisByCase.set(row.caseId, basis);
      caseByRecord.set(row.admittedBasis.recordId, row.caseId);
      const column = finalByCase.get(row.caseId);
      if (column && screeningOutcomeSchema.safeParse(column).success) {
        // Histories can retry unresolved work. Accepted cases have settled in this trace.
        return undefined;
      }
      finalByCase.set(row.caseId, participantColumnV3(attempt, row));
    }
  }
  for (const row of parsed.cases) {
    const expected = finalByCase.get(row.caseId);
    if (
      expected
        ? row.disposition !== expected
        : row.disposition !== 'pending' &&
          row.disposition !== 'deferred' &&
          row.disposition !== 'missing'
    ) {
      return undefined;
    }
  }
  return parsed;
}
