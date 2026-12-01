import { z } from 'zod';

import type { ScreeningOutcome } from '../screening.ts';
import type { Id, Text } from './candidate-profile.ts';
import type {
  SourceWording,
  TimezoneValue,
  WorkLocationValue,
} from './input.ts';

export interface EvidenceRef {
  field: 'title' | 'description' | 'source_fact';
  segmentId: Id;
  quote: string;
}
export type Requirement = 'required' | 'preferred' | 'unspecified';
export type Polarity = 'affirmed' | 'negated';
export type RequirementRole = 'responsibility' | 'qualification' | 'context';
export interface ReasonClaim {
  kind: 'positive_match' | 'uncertainty' | 'constraint' | 'consideration';
  directionId: Id | null;
  summary: Text;
  evidence: readonly EvidenceRef[];
}
export interface RequirementClaim {
  technology: Text;
  role: RequirementRole;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
}
export interface LanguageClaim {
  language: Text;
  level: Text | null;
  wording: Text;
  polarity: Polarity;
  requirement: Requirement;
  evidence: readonly EvidenceRef[];
}
export type EligibilityClaim = (
  | { kind: 'work_location'; value: WorkLocationValue }
  | { kind: 'timezone'; value: TimezoneValue }
  | { kind: 'contractual_eligibility'; value: SourceWording }
) & { evidence: readonly EvidenceRef[] };
export interface HardConflictClaim {
  constraintId: Id;
  evidence: readonly EvidenceRef[];
}
export interface ModelScreeningResultV1 {
  outcome: ScreeningOutcome;
  reasons: readonly ReasonClaim[];
  technical: readonly RequirementClaim[];
  languages: readonly LanguageClaim[];
  eligibility: readonly EligibilityClaim[];
  proposedConflict: HardConflictClaim | null;
}

export const screeningEvidenceRefSchema = z.custom<EvidenceRef>(() => false);
export const modelScreeningResultSchema = z.custom<ModelScreeningResultV1>(
  () => false,
);
