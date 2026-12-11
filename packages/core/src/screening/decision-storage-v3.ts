import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema, type ScreeningOutcome } from '../screening.ts';
import {
  authorizationSchema,
  hardConstraintSchema,
  safeScreeningText,
  screeningId,
  screeningProblemSchema,
} from './candidate-profile.ts';
import type {
  ScreeningDecisionV3,
  ScreeningFactEvidenceV3,
  ScreeningValidationV3,
} from './decision-contracts-v3.ts';
import {
  screeningCriticalClaimV3Schema,
  screeningTechnicalClaimV3Schema,
  screeningVerifierVersionV3,
} from './decision-v3.ts';
import { screeningBasisIdentitySchema, screeningInputSchema } from './input.ts';
import {
  screeningMeterEvidenceSchema,
  screeningQuotaTimeSchema,
  screeningRequestDigestSchema,
  type ScreeningMeterEvidenceV3,
} from './quota.ts';

export interface ScreeningParticipantEvidenceV3 {
  readonly id: string;
  readonly present: boolean;
  readonly structuralValid: boolean;
  readonly rawOutcome: ScreeningOutcome | null;
  readonly factualEvidence: readonly ScreeningFactEvidenceV3[];
  readonly validation: ScreeningValidationV3 | null;
}

export interface ScreeningResultV3 {
  readonly schemaVersion: 3;
  readonly attemptId: string;
  readonly position: number;
  readonly decision: ScreeningDecisionV3;
}

export interface ScreeningPhysicalReceiptV3 {
  readonly schemaVersion: 3;
  readonly delivery: 'unsent' | 'possible' | 'responded';
  readonly observedStart: boolean;
  readonly completion: 'evidenced' | 'unproven';
  readonly envelope: 'attributable' | 'unsafe' | null;
  readonly disposition:
    | 'completed'
    | 'generation_failed'
    | 'unproven_completion'
    | 'cleanup_failed'
    | 'refused'
    | 'timeout'
    | 'transport_failure'
    | 'unsent';
  readonly metering: ScreeningMeterEvidenceV3;
  readonly receiptDigest?: string | undefined;
  readonly status?: number | undefined;
  readonly code?: 'json_validate_failed' | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly finishReason?: 'stop' | 'content_filter' | undefined;
  readonly terminal?: 'verified' | 'unproven' | undefined;
  readonly latencyMs?: number | undefined;
}

const sourceRef = screeningTechnicalClaimV3Schema.shape.ref;
const ref = z.string().regex(/^[a-z][a-z0-9._:-]{0,79}$/u);
const storedText = z
  .string()
  .min(1)
  .max(10_240)
  .refine((value) => safeScreeningText(value, true));
const evidence = z.strictObject({ ref: sourceRef, quote: storedText });
const profileRef = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('direction'), ref, label: storedText }),
  z.strictObject({
    kind: z.literal('experience'),
    ref,
    roleFamily: storedText,
    tier: z.enum([
      'commercial_production',
      'independent',
      'portfolio',
      'training',
    ]),
  }),
  z.strictObject({
    kind: z.literal('skill'),
    ref,
    label: storedText,
    experienceIds: screeningId.array().max(16),
  }),
  z.strictObject({ kind: z.literal('rule'), ref, rule: hardConstraintSchema }),
]);
export const screeningLocalIdV3Schema = z.enum(['p1', 'p2']);
export const screeningPositionV3Schema = z.int().min(0).max(1);
export const screeningParticipationSlotV3Schema = z.strictObject({
  localId: screeningLocalIdV3Schema,
  position: screeningPositionV3Schema,
});
export const screeningRequestBindingV3Schema = z.strictObject({
  requestDigest: screeningRequestDigestSchema,
  bodyDigest: screeningRequestDigestSchema,
  captureDigest: screeningRequestDigestSchema,
  descriptorDigest: screeningRequestDigestSchema.optional(),
});
export const screeningParticipationDispositionV3Schema = z.enum([
  'accepted',
  'missing',
  'invalid',
  'unsafe',
  'unresolved',
  'refused',
]);
export const screeningAttemptStateV3Schema = z.enum([
  'reserved',
  'authorized',
  'settled',
  'abandoned',
]);
export const screeningQuotaDeferredV3Schema = z.literal(true);
export const screeningDecisionStorageV3Schema = z
  .strictObject({
    id: screeningLocalIdV3Schema,
    basis: screeningBasisIdentitySchema,
    contractVersion: z.literal(3),
    verifierVersion: z.literal(screeningVerifierVersionV3),
    outcome: screeningOutcomeSchema,
    links: z
      .strictObject({
        relation: z.enum([
          'supports',
          'transfers',
          'gap',
          'uncertain',
          'conflicts',
        ]),
        profileRefs: profileRef.array().max(3),
        evidence: evidence.array().min(1).max(2),
      })
      .array()
      .min(1)
      .max(2),
    reasons: storedText.array().max(32),
    sourceFacts: screeningInputSchema.out.shape.vacancy.shape.facts,
    authorization: authorizationSchema.array().max(16),
    critical: z
      .strictObject({
        kind: z.enum([
          'work_countries',
          'language',
          'work_arrangement',
          'employment_arrangement',
        ]),
        relation: z.string().max(16),
        values: z.string().min(1).max(16).array().max(64),
        level: z
          .enum(['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'native'])
          .nullable(),
        ref: sourceRef,
      })
      .refine(
        (value) =>
          screeningCriticalClaimV3Schema.safeParse({
            ...value,
            level: value.level ?? '',
          }).success,
      )
      .array()
      .max(16),
    technical: screeningTechnicalClaimV3Schema.array().max(16),
    technicalEvidence: evidence.array().max(12),
  })
  .refine(
    (value) =>
      value.critical.length + value.technical.length <= 16 &&
      Buffer.byteLength(canonicalIngestionJson(value)) <= 10_240,
  );

export const screeningResultV3Schema = z.strictObject({
  schemaVersion: z.literal(3),
  attemptId: screeningRequestDigestSchema,
  position: screeningPositionV3Schema,
  decision: screeningDecisionStorageV3Schema,
});
const facts = z
  .discriminatedUnion('disposition', [
    z.strictObject({ disposition: z.literal('unavailable') }),
    z.strictObject({
      disposition: z.enum(['verified', 'unsupported']),
      claim: screeningCriticalClaimV3Schema,
    }),
  ])
  .array()
  .max(16);
const rawTechnical = z
  .strictObject({
    claim: screeningTechnicalClaimV3Schema,
    disposition: z.enum(['grounded', 'unsupported']),
  })
  .array()
  .max(16);
const observationFields = {
  id: screeningLocalIdV3Schema,
  present: z.boolean(),
  structuralValid: z.boolean(),
  rawOutcome: screeningOutcomeSchema.nullable(),
  factualEvidence: facts,
};
const validationFields = {
  structuralValid: z.boolean(),
  factualEvidence: facts,
  rawTechnical: rawTechnical.optional(),
};

export const screeningObservationV3Schema = z
  .strictObject({
    ...observationFields,
    validation: z
      .discriminatedUnion('kind', [
        z.strictObject({
          ...validationFields,
          kind: z.literal('ok'),
          value: screeningDecisionStorageV3Schema,
        }),
        z.strictObject({
          ...validationFields,
          kind: z.literal('unresolved'),
          problem: screeningProblemSchema,
        }),
      ])
      .nullable(),
  })
  .refine(
    (value) =>
      value.factualEvidence.length +
        (value.validation?.rawTechnical?.length ?? 0) <=
        16 &&
      (!value.validation ||
        (value.validation.structuralValid === value.structuralValid &&
          canonicalIngestionJson(value.factualEvidence) ===
            canonicalIngestionJson(value.validation.factualEvidence))) &&
      (value.present || (!value.structuralValid && value.rawOutcome === null)),
  )
  .refine(
    ({
      id,
      present,
      structuralValid,
      rawOutcome,
      factualEvidence,
      validation,
    }) => {
      if (!present) {
        return validation === null && factualEvidence.length === 0;
      }
      if (!validation || (structuralValid && rawOutcome === null)) {
        return false;
      }
      if (validation.kind !== 'ok') {
        return true;
      }
      const { value } = validation;
      const verified = factualEvidence.flatMap((fact) =>
        fact.disposition === 'verified'
          ? [{ ...fact.claim, level: fact.claim.level || null }]
          : [],
      );
      const technical =
        validation.rawTechnical?.flatMap((claim) =>
          claim.disposition === 'grounded' ? [claim.claim] : [],
        ) ?? [];
      return (
        structuralValid &&
        value.id === id &&
        value.outcome === rawOutcome &&
        canonicalIngestionJson(value.critical) ===
          canonicalIngestionJson(verified) &&
        canonicalIngestionJson(value.technical) ===
          canonicalIngestionJson(technical)
      );
    },
  );

// The accepted decision is stored by the work row, and factual evidence is shared
// by the observation and its validation view.
export const screeningStoredObservationV3Schema = z
  .strictObject({
    ...observationFields,
    validation: z
      .discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('ok'),
          rawTechnical: rawTechnical.optional(),
        }),
        z.strictObject({
          kind: z.literal('unresolved'),
          problem: screeningProblemSchema,
          rawTechnical: rawTechnical.optional(),
        }),
      ])
      .nullable(),
  })
  .refine(
    (value) =>
      value.factualEvidence.length +
        (value.validation?.rawTechnical?.length ?? 0) <=
        16 &&
      (value.present || (!value.structuralValid && value.rawOutcome === null)),
  );

export const screeningPhysicalReceiptV3Schema = z
  .strictObject({
    schemaVersion: z.literal(3),
    delivery: z.enum(['unsent', 'possible', 'responded']),
    observedStart: z.boolean(),
    completion: z.enum(['evidenced', 'unproven']),
    envelope: z.enum(['attributable', 'unsafe']).nullable(),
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
    metering: screeningMeterEvidenceSchema,
    receiptDigest: screeningRequestDigestSchema.optional(),
    status: z.int().min(100).max(599).optional(),
    code: z.literal('json_validate_failed').optional(),
    retryAfterMs: screeningQuotaTimeSchema.optional(),
    finishReason: z.enum(['stop', 'content_filter']).optional(),
    terminal: z.enum(['verified', 'unproven']).optional(),
    latencyMs: z.int().nonnegative().max(31_000).optional(),
  })
  .refine((receipt) => {
    if (receipt.delivery === 'unsent') {
      return (
        !receipt.observedStart &&
        receipt.completion === 'unproven' &&
        (receipt.disposition === 'unsent' ||
          receipt.disposition === 'timeout') &&
        receipt.metering.kind === 'absent' &&
        receipt.envelope === null &&
        receipt.receiptDigest === undefined &&
        receipt.terminal !== 'verified' &&
        receipt.finishReason === undefined &&
        receipt.latencyMs === undefined
      );
    }
    if (
      receipt.completion === 'evidenced' &&
      (receipt.delivery !== 'responded' || !receipt.observedStart)
    ) {
      return false;
    }
    return (
      receipt.disposition !== 'generation_failed' ||
      (receipt.status === 400 &&
        receipt.code === 'json_validate_failed' &&
        receipt.completion === 'evidenced')
    );
  });
