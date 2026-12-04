import type { ScreeningOutcome } from '../screening.ts';
import type { Problem } from './candidate-profile.ts';
import type { ScreeningProfileRefV3 } from './input-v3.ts';
import type {
  CompactProfileV1,
  ScreeningBasisIdentityV1,
  SourceFact,
} from './input.ts';

export interface ScreeningLinkV3 {
  readonly relation:
    'supports' | 'transfers' | 'gap' | 'uncertain' | 'conflicts';
  readonly profileRefs: readonly string[];
  readonly refs: readonly string[];
}

export interface ScreeningCriticalClaimV3 {
  readonly kind:
    | 'work_countries'
    | 'language'
    | 'work_arrangement'
    | 'employment_arrangement';
  readonly relation: string;
  readonly values: readonly string[];
  readonly level: string;
  readonly ref: string;
}

export interface ScreeningTechnicalClaimV3 {
  readonly name: string;
  readonly role: 'responsibility' | 'qualification' | 'context';
  readonly requirement: 'required' | 'preferred' | 'unspecified';
  readonly polarity: 'affirmed' | 'negated';
  readonly ref: string;
}

export interface ScreeningMemberV3 {
  readonly id: string;
  readonly outcome: ScreeningOutcome;
  readonly links: readonly ScreeningLinkV3[];
  readonly conditionRefs: readonly string[];
  readonly critical: readonly ScreeningCriticalClaimV3[];
  readonly technical: readonly ScreeningTechnicalClaimV3[];
}

export interface ScreeningFactEvidenceV3 {
  readonly claim?: ScreeningCriticalClaimV3;
  readonly disposition: 'verified' | 'unsupported' | 'unavailable';
}

export interface ScreeningTechnicalEvidenceV3 {
  readonly claim: ScreeningTechnicalClaimV3;
  readonly disposition: 'grounded' | 'unsupported';
}

export interface ScreeningDecisionV3 {
  readonly id: string;
  readonly basis: ScreeningBasisIdentityV1;
  readonly contractVersion: 3;
  readonly verifierVersion: string;
  readonly outcome: ScreeningOutcome;
  readonly links: readonly {
    readonly relation: ScreeningLinkV3['relation'];
    readonly profileRefs: readonly ScreeningProfileRefV3[];
    readonly evidence: readonly {
      readonly ref: string;
      readonly quote: string;
    }[];
  }[];
  readonly reasons: readonly string[];
  readonly sourceFacts: readonly SourceFact[];
  readonly authorization: CompactProfileV1['work']['authorization'];
  readonly critical: readonly (Omit<ScreeningCriticalClaimV3, 'level'> & {
    readonly level: string | null;
  })[];
  readonly technical: readonly ScreeningTechnicalClaimV3[];
  readonly technicalEvidence: readonly EvidenceV3[];
}

export type ScreeningValidationV3 = {
  readonly structuralValid: boolean;
  readonly factualEvidence: readonly ScreeningFactEvidenceV3[];
  readonly rawTechnical?: readonly ScreeningTechnicalEvidenceV3[];
} & (
  | { readonly kind: 'ok'; readonly value: ScreeningDecisionV3 }
  | { readonly kind: 'unresolved'; readonly problem: Problem }
);

export interface EvidenceV3 {
  readonly ref: string;
  readonly quote: string;
}
