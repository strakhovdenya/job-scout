import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import {
  identityForProfile,
  parseScreeningProfile,
} from './candidate-profile.ts';
import { freezeScreeningData, recognizesScreeningBasis } from './input.ts';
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
  | {
      readonly ref: string;
      readonly kind: 'rule';
      readonly rule: CandidateProfileV1['hardConstraints'][number];
    };

type Immutable<T> = T extends object
  ? { readonly [Key in keyof T]: Immutable<T[Key]> }
  : T;

export type ScreeningContextV3 = Immutable<{
  contractVersion: 3;
  profileIdentity: CandidateProfileIdentityV1;
  profile: CompactProfileV1;
  profileRefs: readonly ScreeningProfileRefV3[];
  vacancies: readonly (Readonly<ScreeningInputV1['vacancy']> & {
    readonly id: string;
    readonly basis: ScreeningBasisIdentityV1;
  })[];
}>;

const admittedContexts = new WeakSet<ScreeningContextV3>();
const exposedCredential =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gsk_[\w-]{20,}|sk-(?:proj-)?[\w-]{20,}|AIza[\w-]{30,})\b|\b(?:api[ _-]?key|access[ _-]?token|password)\s*[:=]\s*[\w+./=-]{12,}\b/iu;

export function recognizesScreeningContextV3(
  context: ScreeningContextV3,
): boolean {
  return admittedContexts.has(context);
}

function profileRefs(profile: CandidateProfileV1): ScreeningProfileRefV3[] {
  return [
    ...[...profile.directions.primary, ...profile.directions.additional].map(
      ({ id, label }) => ({
        kind: 'direction' as const,
        ref: 'direction:' + id,
        label,
      }),
    ),
    ...profile.experience.map(({ id, roleFamily, tier }) => ({
      kind: 'experience' as const,
      ref: 'experience:' + id,
      roleFamily,
      tier,
    })),
    ...profile.transferableSkills.map(({ label, experienceIds }, index) => ({
      kind: 'skill' as const,
      ref: 'skill:' + String(index + 1),
      label,
      experienceIds,
    })),
    ...profile.hardConstraints.map((rule) => ({
      kind: 'rule' as const,
      ref: 'rule:' + rule.id,
      rule,
    })),
  ];
}

export function prepareScreeningContextV3(
  profile: CandidateProfileV1,
  bases: readonly ScreeningBasisV1[],
): Result<ScreeningContextV3> {
  const parsed = parseScreeningProfile(profile);
  if (parsed.kind === 'unresolved') {
    return parsed;
  }
  const [first] = bases;
  if (!first || bases.length > 2 || !recognizesScreeningBasis(first)) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_evidence_basis', field: 'request' },
    };
  }
  const identity = identityForProfile(parsed.value);
  const profileIdentity = canonicalIngestionJson(identity);
  const records = new Set<string>();
  const vacancies: ScreeningContextV3['vacancies'][number][] = [];
  for (const basis of bases) {
    if (
      !recognizesScreeningBasis(basis) ||
      records.has(basis.identity.recordId)
    ) {
      return {
        kind: 'unresolved',
        problem: { code: 'invalid_evidence_basis', field: 'request' },
      };
    }
    if (canonicalIngestionJson(basis.identity.profile) !== profileIdentity) {
      return {
        kind: 'unresolved',
        problem: { code: 'binding_mismatch', field: 'profile' },
      };
    }
    if (exposedCredential.test(canonicalIngestionJson(basis.input))) {
      return {
        kind: 'unresolved',
        problem: { code: 'unsafe_input', field: 'request' },
      };
    }
    records.add(basis.identity.recordId);
    vacancies.push({
      ...basis.input.vacancy,
      basis: basis.identity,
      id: 'p' + String(vacancies.length + 1),
    });
  }
  const context = freezeScreeningData<ScreeningContextV3>({
    contractVersion: 3,
    profileIdentity: identity,
    profile: first.input.profile,
    profileRefs: profileRefs(parsed.value),
    vacancies,
  });
  admittedContexts.add(context);
  return { kind: 'ok', value: context };
}
