import { z } from 'zod';
import { instantSchema } from '../ingestion/values.ts';
import {
  compareScreeningText,
  isScreeningData,
  screeningId,
} from './candidate-profile.ts';
import { screeningDecisionSchema, deterministicConflict } from './decision.ts';
import {
  containsTerm,
  directionTerms,
  distinctEvidenceCount,
  screeningEvidenceRefSchema,
  supportsDuty,
} from './evidence.ts';
import {
  recognizesScreeningBasis,
  type ScreeningTextSegment,
} from './input.ts';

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

const scopeRules = [
  'accounting_duties',
  'driving_duties',
  'exclusive_outside_direction',
] as const;
export const screeningScopeProofSchema = z.strictObject({
  ruleVersion: z.literal(1),
  rule: z.enum(scopeRules),
  coverage: z.literal('full_as_supplied'),
  reason: z.literal('affirmative_non_target_primary_duties'),
  duties: z
    .array(screeningEvidenceRefSchema)
    .min(2)
    .max(12)
    .refine(
      (duties) =>
        distinctEvidenceCount(duties) === duties.length &&
        duties.every(({ field }) => field === 'description'),
    ),
});
export const screeningTriageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('professional_out_of_scope'),
    proof: screeningScopeProofSchema,
  }),
  z.strictObject({
    kind: z.literal('hard_conflict'),
    decision: screeningDecisionSchema.refine(
      ({ outcome }) => outcome === 'skip',
    ),
  }),
  z.strictObject({
    kind: z.literal('potentially_relevant'),
    proof: z.strictObject({
      directionIds: z.array(screeningId).min(1).max(32),
      evidence: z.array(screeningEvidenceRefSchema).min(1).max(12),
    }),
  }),
  z.strictObject({ kind: z.literal('insufficient_evidence') }),
]);
export const screeningWorkItemSchema = z.strictObject({
  caseId: screeningId,
  dueAt: instantSchema,
  eligibleAt: instantSchema,
  expiresAt: instantSchema.nullable(),
  relevance: z.enum(['potentially_relevant', 'insufficient_evidence']),
});
export const screeningWorkOrderSchema = z
  .strictObject({
    ordered: z.array(screeningId).max(60),
    notDue: z.array(screeningId).max(60),
    expired: z.array(screeningId).max(60),
  })
  .refine(({ ordered, notDue, expired }) => {
    const ids = [...ordered, ...notDue, ...expired];
    return ids.length <= 60 && new Set(ids).size === ids.length;
  });

type Description = Extract<ScreeningTextSegment, { field: 'description' }>;

const currentPrimaryDuties = /^Your (?:sole|only) primary duties are (.+)$/iu;
const additionalDuties = /^You (?:spend your working hours )?(.+)$/iu;

const scopeCases: readonly {
  rule: ScopeProof['rule'];
  role: RegExp;
  duty: RegExp;
}[] = [
  {
    rule: 'accounting_duties',
    role: /^This is exclusively an accounting role$/iu,
    duty: /^(?:prepar(?:e|ing) statutory accounts|reconcil(?:e|ing) general ledger accounts|prepar(?:e|ing) tax returns|clos(?:e|ing) monthly financial ledgers)$/iu,
  },
  {
    rule: 'driving_duties',
    role: /^This is exclusively commercial driving$/iu,
    duty: /^(?:driv(?:e|ing) a delivery truck|transport(?:ing)? (?:customer )?cargo|load(?:ing)? cargo|deliver(?:ing)? it to customers(?: on assigned routes)?)$/iu,
  },
  {
    rule: 'exclusive_outside_direction',
    role: /^This is exclusively hands-on grounds maintenance$/iu,
    duty: /^(?:plant(?:ing)? trees|prun(?:e|ing) shrubs(?: on the grounds)?|water(?:ing)? flower beds|mow(?:ing)? lawns)$/iu,
  },
];

function scopeDuties(
  descriptions: readonly Description[],
  role: RegExp,
  duty: RegExp,
): EvidenceRef[] | undefined {
  const duties = new Map<string, EvidenceRef>();
  let exclusive = false;
  for (const { segmentId, text } of descriptions) {
    for (const sentence of text.trim().split(/(?<=\.)\s+/u)) {
      if (!sentence.endsWith('.')) {
        return undefined;
      }
      const statement = sentence.slice(0, -1);
      const primary = currentPrimaryDuties.exec(statement);
      if (role.test(statement)) {
        exclusive = true;
        continue;
      }
      const list = primary?.[1] ?? additionalDuties.exec(statement)?.[1];
      if (!list) {
        return undefined;
      }
      exclusive ||= primary !== null;
      for (const quote of list.split(/,\s*|\s+and\s+/iu)) {
        if (!duty.test(quote)) {
          return undefined;
        }
        duties.set(quote.toLowerCase(), {
          field: 'description',
          segmentId,
          quote,
        });
      }
    }
  }
  if (!exclusive || duties.size < 2 || duties.size > 12) {
    return undefined;
  }
  return [...duties.values()];
}

function scopeProof(
  basis: ScreeningBasisV1,
  descriptions: readonly Description[],
): ScopeProof | undefined {
  if (basis.input.vacancy.coverage !== 'full_as_supplied') {
    return undefined;
  }
  const title = basis.input.vacancy.segments[0]?.text ?? '';
  if (
    /\b(?:software|engineer|developer|programmer|frontend|backend|platform|automation)\b/iu.test(
      title,
    )
  ) {
    return undefined;
  }
  const { primary, additional } = basis.input.profile.directions;
  const targetTerms = [...primary, ...additional].flatMap(directionTerms);
  const transferable = basis.input.profile.transferableSkills.map(
    ({ label }) => label,
  );
  if (
    [...targetTerms, ...transferable].some((term) => {
      return (
        containsTerm(title, term) ||
        descriptions.some(({ text }) => containsTerm(text, term))
      );
    })
  ) {
    return undefined;
  }
  for (const { rule, role, duty } of scopeCases) {
    const duties = scopeDuties(descriptions, role, duty);
    if (duties) {
      return {
        ruleVersion: 1,
        rule,
        coverage: 'full_as_supplied',
        reason: 'affirmative_non_target_primary_duties',
        duties,
      };
    }
  }
  return undefined;
}

export function preScreenVacancy(basis: ScreeningBasisV1): Result<TriageV1> {
  if (!recognizesScreeningBasis(basis)) {
    return {
      kind: 'unresolved',
      problem: { code: 'binding_mismatch', field: 'evidence' },
    };
  }
  const hardConflict = deterministicConflict(basis);
  if (hardConflict) {
    return {
      kind: 'ok',
      value: { kind: 'hard_conflict', decision: hardConflict },
    };
  }
  const { primary, additional } = basis.input.profile.directions;
  const descriptions = basis.input.vacancy.segments.filter(
    (segment): segment is Description => segment.field === 'description',
  );
  const cues = [...primary, ...additional].map((direction) => ({
    id: direction.id,
    terms: directionTerms(direction),
  }));
  const matched = new Set<string>();
  const evidence: EvidenceRef[] = [];
  for (const { text, segmentId } of descriptions) {
    const clauses = text.split(/(?<=[.!?])\s+/u);
    for (const quote of clauses) {
      if (Buffer.byteLength(quote) > 256 || !supportsDuty(quote)) {
        continue;
      }
      const relevant = cues.filter(({ terms }) =>
        terms.some((term) => containsTerm(quote, term)),
      );
      if (relevant.length > 0) {
        for (const { id } of relevant) {
          matched.add(id);
        }
        if (evidence.length < 12) {
          evidence.push({ field: 'description', segmentId, quote });
        }
      }
    }
  }
  if (evidence.length > 0) {
    return {
      kind: 'ok',
      value: {
        kind: 'potentially_relevant',
        proof: {
          directionIds: [...matched].sort(compareScreeningText),
          evidence,
        },
      },
    };
  }
  const proof = scopeProof(basis, descriptions);
  if (proof) {
    return { kind: 'ok', value: { kind: 'professional_out_of_scope', proof } };
  }
  return { kind: 'ok', value: { kind: 'insufficient_evidence' } };
}

function oldestFirst(a: ScreeningWorkItem, b: ScreeningWorkItem): number {
  return (
    compareScreeningText(a.eligibleAt, b.eligibleAt) ||
    compareScreeningText(a.dueAt, b.dueAt) ||
    compareScreeningText(a.caseId, b.caseId)
  );
}

export function orderScreeningWork(
  items: readonly ScreeningWorkItem[],
  now: Instant,
): Result<ScreeningWorkOrder> {
  const parsed = z
    .unknown()
    .refine((value) => isScreeningData(value))
    .pipe(z.array(screeningWorkItemSchema).max(60))
    .safeParse(items);
  if (
    !parsed.success ||
    !instantSchema.safeParse(now).success ||
    new Set(parsed.data.map(({ caseId }) => caseId)).size !== parsed.data.length
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_work_order', field: 'evaluation' },
    };
  }
  const expired: string[] = [];
  const notDue: string[] = [];
  const due: ScreeningWorkItem[] = [];
  for (const item of parsed.data) {
    if (item.expiresAt !== null && item.expiresAt <= now) {
      expired.push(item.caseId);
    } else if (item.dueAt > now || item.eligibleAt > now) {
      notDue.push(item.caseId);
    } else {
      due.push(item);
    }
  }

  const urgencyBoundary = Date.parse(now) + 86_400_000;
  const urgency = (item: ScreeningWorkItem): number => {
    if (item.expiresAt !== null) {
      const expiration = Date.parse(item.expiresAt);
      if (expiration <= urgencyBoundary) {
        return expiration;
      }
    }
    return Number.MAX_SAFE_INTEGER;
  };
  const relevantFirst = (
    a: ScreeningWorkItem,
    b: ScreeningWorkItem,
  ): number => {
    return (
      Number(b.relevance === 'potentially_relevant') -
        Number(a.relevance === 'potentially_relevant') ||
      urgency(a) - urgency(b) ||
      compareScreeningText(a.eligibleAt, b.eligibleAt) ||
      compareScreeningText(a.caseId, b.caseId)
    );
  };
  const oldest = due.toSorted(oldestFirst);
  const preferred = due.toSorted(relevantFirst);
  const used = new Set<string>();
  const ordered: string[] = [];
  for (let index = 0; index < due.length; index += 1) {
    const sequence = index % 4 === 0 ? oldest : preferred;
    const next = sequence.find(({ caseId }) => !used.has(caseId));
    if (next) {
      used.add(next.caseId);
      ordered.push(next.caseId);
    }
  }
  return {
    kind: 'ok',
    value: {
      ordered,
      notDue: notDue.sort(compareScreeningText),
      expired: expired.sort(compareScreeningText),
    },
  };
}
