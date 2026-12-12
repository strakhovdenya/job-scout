import { z } from 'zod';
import { canonicalIngestionJson } from '../ingestion/canonical-json.ts';
import { screeningOutcomeSchema } from '../screening.ts';
import {
  employmentModeSchema,
  isScreeningData,
  screeningCountry,
  workModeSchema,
} from './candidate-profile.ts';
import { claimText } from './evidence.ts';
import {
  hasTechnicalEvidenceV3,
  isStandaloneConditionV3,
  resolveEvidenceV3,
  verifyCriticalV3,
} from './evidence-v3.ts';
import { renderScreeningReasonsV3 } from './explanation-v3.ts';
import { recognizesScreeningContextV3 } from './input-v3.ts';
import { freezeScreeningData } from './input.ts';
import type { ScreeningOutcome } from '../screening.ts';
import type { Problem } from './candidate-profile.ts';
import type { ScreeningContextV3, ScreeningProfileRefV3 } from './input-v3.ts';
import type {
  EvidenceV3,
  ScreeningCriticalClaimV3,
  ScreeningDecisionV3,
  ScreeningFactEvidenceV3,
  ScreeningLinkV3,
  ScreeningMemberV3,
  ScreeningTechnicalEvidenceV3,
  ScreeningValidationV3,
} from './decision-contracts-v3.ts';

const maxClaims = 16;
export const screeningVerifierVersionV3 = 'screening-v3-facts-2';
const sourceRef = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const profileRef = z.string().regex(/^[a-z][a-z0-9._:-]{0,79}$/u);
const wireLevel = z.union([
  z.literal(''),
  z.enum(['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'native']),
]);
const linkSchema = z
  .strictObject({
    relation: z.enum([
      'supports',
      'transfers',
      'gap',
      'uncertain',
      'conflicts',
    ]),
    profileRefs: uniqueRefs(profileRef, 3),
    refs: uniqueRefs(sourceRef, 2).min(1),
  })
  .refine(({ relation, profileRefs }) => {
    if (relation === 'transfers') {
      return profileRefs.length >= 2;
    }
    return relation === 'uncertain' || profileRefs.length > 0;
  });
export const screeningCriticalClaimV3Schema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('work_countries'),
      relation: z.enum(['only', 'allows', 'worldwide']),
      values: uniqueRefs(screeningCountry, 64),
      level: z.literal(''),
      ref: sourceRef,
    })
    .refine(({ relation, values }) =>
      relation === 'worldwide' ? !values.length : values.length > 0,
    ),
  z.strictObject({
    kind: z.literal('language'),
    relation: z.enum(['required', 'preferred', 'not_required']),
    values: z.tuple([z.string().regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/u)]),
    level: wireLevel,
    ref: sourceRef,
  }),
  z.strictObject({
    kind: z.literal('work_arrangement'),
    relation: z.enum(['offered', 'only']),
    values: uniqueRefs(workModeSchema, 3).min(1),
    level: z.literal(''),
    ref: sourceRef,
  }),
  z.strictObject({
    kind: z.literal('employment_arrangement'),
    relation: z.enum(['offered', 'only']),
    values: uniqueRefs(employmentModeSchema, 4).min(1),
    level: z.literal(''),
    ref: sourceRef,
  }),
]);
export const screeningTechnicalClaimV3Schema = z.strictObject({
  name: claimText,
  role: z.enum(['responsibility', 'qualification', 'context']),
  requirement: z.enum(['required', 'preferred', 'unspecified']),
  polarity: z.enum(['affirmed', 'negated']),
  ref: sourceRef,
});
const memberSchema = z
  .strictObject({
    id: z.enum(['p1', 'p2']),
    outcome: screeningOutcomeSchema,
    links: z.array(linkSchema).min(1).max(2),
    conditionRefs: uniqueRefs(sourceRef, 4),
    critical: z.array(screeningCriticalClaimV3Schema).max(maxClaims),
    technical: z.array(screeningTechnicalClaimV3Schema).max(maxClaims),
  })
  .refine(
    ({ critical, technical }) =>
      critical.length + technical.length <= maxClaims,
  );

function uniqueRefs<T extends z.ZodType<string>>(item: T, max: number) {
  // The array's own bound is applied before the member can enter grounding.
  return z
    .array(item)
    .max(max)
    .check((ctx) => {
      if (new Set(ctx.value).size !== ctx.value.length) {
        ctx.issues.push({
          code: 'custom',
          input: ctx.value,
          message: 'Duplicate entry',
        });
      }
    });
}

type Vacancy = ScreeningContextV3['vacancies'][number];
type Link = ScreeningDecisionV3['links'][number];
type Rule = Extract<ScreeningProfileRefV3, { kind: 'rule' }>['rule'];
const ruleKinds = {
  eligible_work_country: 'work_countries',
  allowed_work_arrangement: 'work_arrangement',
  allowed_employment_arrangement: 'employment_arrangement',
} as const;

function unresolved(
  structuralValid: boolean,
  factualEvidence: readonly ScreeningFactEvidenceV3[],
  code: Problem['code'] = 'invalid_evidence_basis',
  rawTechnical?: readonly ScreeningTechnicalEvidenceV3[],
): ScreeningValidationV3 {
  return freezeScreeningData({
    kind: 'unresolved',
    problem: { code, field: structuralValid ? 'evidence' : 'response' },
    structuralValid,
    factualEvidence,
    ...(rawTechnical ? { rawTechnical } : {}),
  });
}

function recoverCriticalClaims(
  member: unknown,
): (ScreeningCriticalClaimV3 | undefined)[] {
  if (
    typeof member !== 'object' ||
    member === null ||
    !('critical' in member) ||
    !Array.isArray(member.critical)
  ) {
    return [];
  }
  return member.critical.slice(0, maxClaims).map((value: unknown) => {
    const row = screeningCriticalClaimV3Schema.safeParse(value);
    return row.success ? row.data : undefined;
  });
}

function observeFact(
  vacancy: Vacancy | undefined,
  claim: ScreeningCriticalClaimV3 | undefined,
): ScreeningFactEvidenceV3 {
  if (!claim) {
    return { disposition: 'unavailable' };
  }
  const verified =
    vacancy &&
    verifyCriticalV3(vacancy, claim, resolveEvidenceV3(vacancy, claim.ref));
  return { claim, disposition: verified ? 'verified' : 'unsupported' };
}

function normalizedRuleOperand(
  vacancy: Vacancy,
  refs: readonly string[],
  rule: Rule,
): boolean {
  if (rule.kind === 'eligible_work_country') {
    return vacancy.facts.some(
      (fact) =>
        fact.kind === 'work_location' &&
        refs.includes(fact.segmentId) &&
        (fact.value.kind === 'countries' || fact.value.kind === 'worldwide'),
    );
  }
  return (
    rule.kind === 'allowed_employment_arrangement' &&
    vacancy.facts.some(
      (fact) =>
        fact.kind === 'employment_types' &&
        refs.includes(fact.segmentId) &&
        !!fact.value?.length,
    )
  );
}

function supportsRuleLink(
  vacancy: Vacancy,
  link: ScreeningLinkV3,
  rule: Rule,
  observations: readonly ScreeningFactEvidenceV3[],
): boolean {
  if (link.relation !== 'conflicts' && link.relation !== 'uncertain') {
    return false;
  }
  const operands = observations.filter(
    ({ claim }) =>
      claim?.kind === ruleKinds[rule.kind] && link.refs.includes(claim.ref),
  );
  if (operands.some(({ disposition }) => disposition !== 'verified')) {
    return false;
  }
  if (link.relation === 'uncertain') {
    return (
      operands.length > 0 || normalizedRuleOperand(vacancy, link.refs, rule)
    );
  }
  const allowed: readonly string[] =
    rule.kind === 'eligible_work_country' ? rule.countries : rule.modes;
  return (
    operands.length > 0 &&
    operands.every(
      ({ claim }) =>
        claim?.relation === 'only' &&
        !claim.values.some((value) => allowed.includes(value)),
    )
  );
}

function resolveLink(
  context: ScreeningContextV3,
  vacancy: Vacancy,
  link: ScreeningLinkV3,
  evidence: ReadonlyMap<string, EvidenceV3>,
  facts: readonly ScreeningFactEvidenceV3[],
): Link | undefined {
  const anchors: ScreeningProfileRefV3[] = [];
  for (const ref of link.profileRefs) {
    const anchor = context.profileRefs.find((entry) => entry.ref === ref);
    if (!anchor) {
      return undefined;
    }
    anchors.push(anchor);
  }
  const quotes: EvidenceV3[] = [];
  for (const ref of link.refs) {
    const quote = evidence.get(ref);
    if (!quote) {
      return undefined;
    }
    quotes.push(quote);
  }
  const rules = anchors.filter((anchor) => anchor.kind === 'rule');
  const hasDirection = anchors.some(({ kind }) => kind === 'direction');
  const hasExperience = anchors.some(
    ({ kind }) => kind === 'experience' || kind === 'skill',
  );
  if (rules.length) {
    const [anchor] = rules;
    if (
      anchors.length !== 1 ||
      !anchor ||
      !supportsRuleLink(vacancy, link, anchor.rule, facts)
    ) {
      return undefined;
    }
  } else {
    if (
      (link.relation === 'supports' || link.relation === 'transfers') &&
      !hasDirection
    ) {
      return undefined;
    }
    if (link.relation === 'transfers' && !hasExperience) {
      return undefined;
    }
    if (
      link.relation === 'conflicts' &&
      !quotes.some(
        ({ ref, quote }) =>
          ref.startsWith('d-') && !isStandaloneConditionV3(quote),
      )
    ) {
      return undefined;
    }
    if (
      link.relation === 'uncertain' &&
      !anchors.length &&
      facts.some(
        ({ claim, disposition }) =>
          claim && link.refs.includes(claim.ref) && disposition !== 'verified',
      )
    ) {
      return undefined;
    }
  }
  return { relation: link.relation, profileRefs: anchors, evidence: quotes };
}

function supportsVerdict(
  outcome: ScreeningOutcome,
  links: readonly ScreeningLinkV3[],
): boolean {
  switch (outcome) {
    case 'worth_exploring':
      return links.some(
        ({ relation }) => relation === 'supports' || relation === 'transfers',
      );
    case 'maybe':
      return links.some(
        ({ relation }) => relation === 'uncertain' || relation === 'gap',
      );
    case 'skip':
      return links.some(({ relation }) => relation === 'conflicts');
  }
}

function memberRefs(member: ScreeningMemberV3): Set<string> {
  return new Set([
    ...member.links.flatMap(({ refs }) => refs),
    ...member.conditionRefs,
    ...member.critical.map(({ ref }) => ref),
    ...member.technical.map(({ ref }) => ref),
  ]);
}

export function validateScreeningDecisionV3(
  context: ScreeningContextV3,
  member: unknown,
): ScreeningValidationV3 {
  if (
    !recognizesScreeningContextV3(context) ||
    !isScreeningData(member, 12, true)
  ) {
    return unresolved(false, [], 'schema_violation');
  }
  const id =
    typeof member === 'object' && member !== null && 'id' in member
      ? member.id
      : null;
  const vacancy = context.vacancies.find((entry) => entry.id === id);
  const parsed = memberSchema.safeParse(member);
  if (!parsed.success) {
    const observations = recoverCriticalClaims(member).map((claim) =>
      observeFact(vacancy, claim),
    );
    return unresolved(false, observations, 'schema_violation');
  }
  const wire = parsed.data;
  const facts = wire.critical.map((claim) => observeFact(vacancy, claim));
  const refs = memberRefs(wire);
  if (refs.size > 12 || !supportsVerdict(wire.outcome, wire.links)) {
    return unresolved(false, facts, 'schema_violation');
  }
  if (!vacancy) {
    return unresolved(true, facts);
  }

  const evidence = new Map<string, EvidenceV3>();
  for (const ref of refs) {
    const quote = resolveEvidenceV3(vacancy, ref);
    if (quote) {
      evidence.set(ref, quote);
    }
  }
  const rawTechnical = wire.technical.map(
    (claim): ScreeningTechnicalEvidenceV3 => {
      const item = evidence.get(claim.ref);
      const grounded =
        item !== undefined && hasTechnicalEvidenceV3(claim, item);
      return { claim, disposition: grounded ? 'grounded' : 'unsupported' };
    },
  );
  const reject = () =>
    unresolved(true, facts, 'invalid_evidence_basis', rawTechnical);
  const links: Link[] = [];
  for (const link of wire.links) {
    const grounded = resolveLink(context, vacancy, link, evidence, facts);
    if (!grounded) {
      return reject();
    }
    links.push(grounded);
  }
  const conditions: string[] = [];
  for (const ref of wire.conditionRefs) {
    const item = evidence.get(ref);
    if (!item) {
      return reject();
    }
    conditions.push(item.quote);
  }
  const technical = rawTechnical
    .filter(({ disposition }) => disposition === 'grounded')
    .map(({ claim }) => claim);
  const verified = facts.flatMap(({ claim, disposition }) =>
    claim && disposition === 'verified' ? [claim] : [],
  );
  const decision = {
    id: vacancy.id,
    basis: vacancy.basis,
    contractVersion: 3,
    verifierVersion: screeningVerifierVersionV3,
    outcome: wire.outcome,
    links,
    sourceFacts: vacancy.facts,
    authorization: context.profile.work.authorization,
    critical: verified.map((claim) => ({
      ...claim,
      level: claim.level || null,
    })),
    technical,
    technicalEvidence: [
      ...new Set(technical.map(({ ref }) => evidence.get(ref))),
    ].filter((item) => item !== undefined),
  } satisfies Omit<ScreeningDecisionV3, 'reasons'>;
  const criticalQuotes = verified.flatMap(({ ref }) => {
    const item = evidence.get(ref);
    return item ? [item.quote] : [];
  });
  const value = {
    ...decision,
    reasons: renderScreeningReasonsV3(
      decision,
      conditions,
      criticalQuotes,
      vacancy.coverage,
    ),
  };
  if (Buffer.byteLength(canonicalIngestionJson(value), 'utf8') > 10 * 1024) {
    return reject();
  }
  return freezeScreeningData({
    kind: 'ok',
    value,
    structuralValid: true,
    factualEvidence: facts,
    rawTechnical,
  });
}
