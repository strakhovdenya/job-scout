import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema } from '../screening.ts';
import { isScreeningData, screeningId } from './candidate-profile.ts';
import {
  claimEvidence,
  claimText,
  screeningClaimArrays,
  withinClaimLimits,
} from './evidence.ts';
import {
  acceptsEligibilityClaim,
  acceptsLanguageClaim,
  hasExactEvidence,
  repeatsRejectedFact,
} from './evidence-v2.ts';
import {
  recognizesScreeningBasis,
  screeningBasisIdentitySchema,
} from './input.ts';

import type { ScreeningOutcome } from '../screening.ts';
import type { Result } from './candidate-profile.ts';
import type {
  EligibilityClaim,
  EvidenceRef,
  LanguageClaim,
  RequirementClaim,
} from './evidence.ts';
import type { ScreeningBasisIdentityV1, ScreeningBasisV1 } from './input.ts';

const reasonKind = {
  worth_exploring: 'positive_match',
  maybe: 'uncertainty',
  skip: 'negative_relevance',
} as const satisfies Record<ScreeningOutcome, string>;

const reasonSchema = z.strictObject({
  kind: z.enum(['positive_match', 'uncertainty', 'negative_relevance']),
  directionId: screeningId.nullable(),
  summary: claimText,
  evidence: claimEvidence,
});

export const modelScreeningWireShapeV2 = z.strictObject({
  ...screeningClaimArrays,
  outcome: screeningOutcomeSchema,
  reasons: z.array(reasonSchema).max(6),
});

const safeData = z
  .unknown()
  .refine((value) => isScreeningData(value, 16, true));

export const modelScreeningResultV2Schema = safeData.pipe(
  modelScreeningWireShapeV2.refine(safeClaims),
);

function hasVerdictSupport({
  outcome,
  reasons,
}: Pick<ModelScreeningResultV2, 'outcome' | 'reasons'>): boolean {
  return reasons.some(
    ({ kind, directionId }) =>
      kind === reasonKind[outcome] &&
      (kind !== 'positive_match' || directionId !== null),
  );
}

function safeClaims(value: ModelScreeningResultV2): boolean {
  const text = [
    ...value.reasons.map(({ summary }) => summary),
    ...value.technical.map(({ technology }) => technology),
    ...value.languages.flatMap(({ wording, language, level }) => [
      wording,
      language,
      level ?? '',
    ]),
  ];
  return (
    withinClaimLimits(value, null) &&
    text.every(
      (field) =>
        !/(?:<[^>]+>|\b(?:https?|ftp):\/\/|\bwww\.|\]\s*\(|\]\s*\[|@[\w.-]+\.[a-z]{2,})/iu.test(
          field,
        ),
    )
  );
}

export const screeningDecisionV2Schema = safeData.pipe(
  modelScreeningWireShapeV2
    .extend({
      contractVersion: z.literal(2),
      basis: screeningBasisIdentitySchema,
    })
    .refine(
      (value) =>
        safeClaims(value) &&
        hasVerdictSupport(value) &&
        Buffer.byteLength(canonicalIngestionJson(value)) <= 10 * 1024,
    ),
);

export interface ModelScreeningResultV2 {
  outcome: ScreeningOutcome;
  reasons: readonly (Omit<z.infer<typeof reasonSchema>, 'evidence'> & {
    evidence: readonly EvidenceRef[];
  })[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
}

export interface ScreeningDecisionV2 extends ModelScreeningResultV2 {
  contractVersion: 2;
  basis: ScreeningBasisIdentityV1;
}

export function validateScreeningDecisionV2(
  basis: ScreeningBasisV1,
  modelResult: unknown,
): Result<ScreeningDecisionV2> {
  if (!recognizesScreeningBasis(basis)) {
    return {
      kind: 'unresolved',
      problem: { code: 'binding_mismatch', field: 'evidence' },
    };
  }
  const parsed = modelScreeningResultV2Schema.safeParse(modelResult);
  if (!parsed.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'schema_violation', field: 'response' },
    };
  }
  const { outcome, reasons, technical, languages, eligibility } = parsed.data;
  const { primary, additional } = basis.input.profile.directions;
  const active = new Set([...primary, ...additional].map(({ id }) => id));
  if (
    reasons.some(
      ({ directionId }) => directionId !== null && !active.has(directionId),
    ) ||
    [...reasons, ...technical, ...languages, ...eligibility].some(
      ({ evidence }) => !hasExactEvidence(basis, evidence),
    )
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_evidence_basis', field: 'evidence' },
    };
  }
  const acceptedLanguages = languages.filter((claim) =>
    acceptsLanguageClaim(basis, claim),
  );
  const acceptedEligibility = eligibility.filter((claim) =>
    acceptsEligibilityClaim(basis, claim),
  );
  const rejectedLanguages = languages.filter(
    (claim) => !acceptedLanguages.includes(claim),
  );
  const rejectedEligibility = eligibility.filter(
    (claim) => !acceptedEligibility.includes(claim),
  );
  const supportedReasons = reasons.filter(
    (reason) =>
      !repeatsRejectedFact(reason, rejectedLanguages, rejectedEligibility),
  );
  if (!hasVerdictSupport({ outcome, reasons: supportedReasons })) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_evidence_basis', field: 'evidence' },
    };
  }
  const decision = {
    contractVersion: 2,
    basis: basis.identity,
    outcome,
    reasons: supportedReasons,
    technical,
    languages: acceptedLanguages,
    eligibility: acceptedEligibility,
  };
  const checked = screeningDecisionV2Schema.safeParse(decision);
  if (!checked.success) {
    return {
      kind: 'unresolved',
      problem: { code: 'projection_too_large', field: 'evidence' },
    };
  }
  return { kind: 'ok', value: checked.data };
}
