import type { ZodSafeParseResult } from 'zod';
import type { ScreeningOutcome } from '../screening.ts';
import type { Result } from './candidate-profile.ts';
import type {
  EligibilityClaim,
  EvidenceRef,
  LanguageClaim,
  RequirementClaim,
} from './evidence.ts';
import type { ScreeningBasisIdentityV1, ScreeningBasisV1 } from './input.ts';

export interface ModelScreeningResultV2 {
  outcome: ScreeningOutcome;
  reasons: readonly {
    kind: 'positive_match' | 'uncertainty' | 'negative_relevance';
    directionId: string | null;
    summary: string;
    evidence: readonly EvidenceRef[];
  }[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
}

export interface ScreeningDecisionV2 extends ModelScreeningResultV2 {
  contractVersion: 2;
  basis: ScreeningBasisIdentityV1;
}

export const modelScreeningResultV2Schema = {
  safeParse(_input: unknown): ZodSafeParseResult<ModelScreeningResultV2> {
    throw new Error('A2 Session 1 scaffold');
  },
};

export const screeningDecisionV2Schema = {
  safeParse(_input: unknown): ZodSafeParseResult<ScreeningDecisionV2> {
    throw new Error('A2 Session 1 scaffold');
  },
};

export function validateScreeningDecisionV2(
  _basis: ScreeningBasisV1,
  _modelResult: unknown,
): Result<ScreeningDecisionV2> {
  throw new Error('A2 Session 1 scaffold');
}
