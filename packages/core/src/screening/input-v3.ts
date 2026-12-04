import type {
  CandidateProfileIdentityV1,
  CandidateProfileV1,
  Experience,
  Result,
} from './candidate-profile.ts';
import type {
  CompactProfileV1,
  ScreeningBasisIdentityV1,
  ScreeningBasisV1,
  ScreeningInputV1,
} from './input.ts';

export type ScreeningProfileRefV3 =
  | { readonly ref: string; readonly kind: 'direction'; readonly label: string }
  | {
      readonly ref: string;
      readonly kind: 'experience';
      readonly roleFamily: string;
      readonly tier: Experience['tier'];
    }
  | {
      readonly ref: string;
      readonly kind: 'skill';
      readonly label: string;
      readonly experienceIds: readonly string[];
    }
  | { readonly ref: string; readonly kind: 'rule' };

export type ScreeningContextV3 = Readonly<{
  contractVersion: 3;
  profileIdentity: CandidateProfileIdentityV1;
  profile: CompactProfileV1;
  profileRefs: readonly ScreeningProfileRefV3[];
  vacancies: readonly (Readonly<ScreeningInputV1['vacancy']> & {
    readonly id: string;
    readonly basis: ScreeningBasisIdentityV1;
  })[];
}>;

export function prepareScreeningContextV3(
  profile: CandidateProfileV1,
  bases: readonly ScreeningBasisV1[],
): Result<ScreeningContextV3>;
export function prepareScreeningContextV3(): never {
  throw new Error('V3 context preparation is unimplemented');
}
