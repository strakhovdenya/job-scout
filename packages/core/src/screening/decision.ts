import { z } from 'zod';

import type { ScreeningOutcome } from '../screening.ts';
import type {
  Country,
  EmploymentMode,
  Id,
  Result,
  WorkMode,
} from './candidate-profile.ts';
import type {
  EligibilityClaim,
  EvidenceRef,
  LanguageClaim,
  ReasonClaim,
  RequirementClaim,
} from './evidence.ts';
import type { ScreeningBasisIdentityV1, ScreeningBasisV1 } from './input.ts';

export interface CountryAlternatives {
  kind: 'eligible_work_country';
  allowed: readonly Country[];
  source: readonly Country[];
}
export interface WorkAlternatives {
  kind: 'allowed_work_arrangement';
  allowed: readonly WorkMode[];
  source: readonly WorkMode[];
}
export interface EmploymentAlternatives {
  kind: 'allowed_employment_arrangement';
  allowed: readonly EmploymentMode[];
  source: readonly EmploymentMode[];
}
export interface HardConflictProof {
  ruleVersion: 1;
  constraintId: Id;
  exclusive: true;
  alternatives: CountryAlternatives | WorkAlternatives | EmploymentAlternatives;
  evidence: readonly EvidenceRef[];
}
export interface ScreeningDecisionV1 {
  contractVersion: 1;
  basis: ScreeningBasisIdentityV1;
  outcome: ScreeningOutcome;
  evidenceVerification:
    'typed_hard_conflict' | 'source_grounded_interpretation';
  rationale:
    'proved_hard_conflict' | 'supported_direction' | 'grounded_uncertainty';
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  hardConflict: HardConflictProof | null;
}

export const screeningDecisionSchema = z.custom<ScreeningDecisionV1>(
  () => false,
);
export function validateScreeningDecision(
  _basis: ScreeningBasisV1,
  _modelResult: unknown,
): Result<ScreeningDecisionV1> {
  throw new Error('not_implemented');
}
