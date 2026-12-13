import type {
  CandidateProfileIdentityV1,
  Result,
} from './screening/candidate-profile.ts';
import type { ScreeningVacancyInputV1 } from './screening/input.ts';

export interface RankingVacancyV1 extends ScreeningVacancyInputV1 {
  readonly datasetId: string;
  readonly campaignId: string;
  readonly caseId: string;
}

export interface RankingInputIdentityV1 {
  readonly datasetId: string;
  readonly campaignId: string;
  readonly caseId: string;
  readonly revision: number;
  readonly provenance: string;
  readonly profile: CandidateProfileIdentityV1;
  readonly projectionVersion: 'ranking-profile-text-v1';
  readonly inputSha256: string;
}

export interface RankingInputV1 {
  readonly schemaVersion: 'ranking-v1';
  readonly identity: RankingInputIdentityV1;
  readonly rankingInputText: string;
}

export interface RankingResultV1 {
  readonly id: 'p1';
  readonly score: number;
  readonly reason: string;
}

export interface RankingObservationV1 {
  readonly expectedId: 'p1';
  readonly attributable: boolean;
  readonly rawScore: number | null;
  readonly result: RankingResultV1 | null;
  readonly disposition: 'valid' | 'invalid_response';
}

export interface RankingAnalysisIdentityV1 extends RankingInputIdentityV1 {
  readonly instructionVersion: 'early-m3-ranking-v1';
  readonly instructionSha256: string;
  readonly wireVersion: 'ranking-singleton-wire-v1';
  readonly serializerVersion: 'ranking-groq-json-v1';
  readonly verifierVersion: 'ranking-response-verifier-v1';
  readonly compatibilityVersion: 'ranking-exact-compatibility-v1';
  readonly descriptorSha256: string;
}

export function prepareRankingInputV1(
  _profile: unknown,
  _vacancy: unknown,
): Result<RankingInputV1> {
  throw new Error('Ranking input contract is not implemented');
}
