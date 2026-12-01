import { z } from 'zod';

import type { Instant } from '../ingestion/run-contracts.ts';
import type { Id, Result } from './candidate-profile.ts';
import type { ScreeningDecisionV1 } from './decision.ts';
import type { EvidenceRef } from './evidence.ts';
import type { ScreeningBasisV1 } from './input.ts';

export interface ScopeProof {
  ruleVersion: 1;
  rule: 'accounting_duties' | 'driving_duties' | 'exclusive_outside_direction';
  coverage: 'full_as_supplied';
  reason: 'affirmative_non_target_primary_duties';
  duties: readonly EvidenceRef[];
}
export interface RelevanceProof {
  directionIds: readonly Id[];
  evidence: readonly EvidenceRef[];
}
export type TriageV1 =
  | { kind: 'professional_out_of_scope'; proof: ScopeProof }
  | { kind: 'hard_conflict'; decision: ScreeningDecisionV1 }
  | { kind: 'potentially_relevant'; proof: RelevanceProof }
  | { kind: 'insufficient_evidence' };
export interface ScreeningWorkItem {
  caseId: Id;
  dueAt: Instant;
  eligibleAt: Instant;
  expiresAt: Instant | null;
  relevance: 'potentially_relevant' | 'insufficient_evidence';
}
export interface ScreeningWorkOrder {
  ordered: readonly Id[];
  notDue: readonly Id[];
  expired: readonly Id[];
}

export const screeningTriageSchema = z.custom<TriageV1>(() => false);
export const screeningWorkItemSchema = z.custom<ScreeningWorkItem>(() => false);
export const screeningWorkOrderSchema = z.custom<ScreeningWorkOrder>(
  () => false,
);
export function preScreenVacancy(_basis: ScreeningBasisV1): Result<TriageV1> {
  throw new Error('not_implemented');
}
export function orderScreeningWork(
  _items: readonly ScreeningWorkItem[],
  _now: Instant,
): Result<ScreeningWorkOrder> {
  throw new Error('not_implemented');
}
