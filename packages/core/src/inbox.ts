import { z } from 'zod';
import { sourceKeySchema } from './ingestion/attempt.ts';
import {
  rankingDecisionsResultSchema,
  type RankingDecisionsResult,
} from './ranking-decisions.ts';
import { workerRunSummarySchema } from './worker-config.ts';

export const INBOX_DEFAULT_LIMIT = 200;
export const INBOX_MAX_LIMIT = 200;

export const INBOX_VERDICTS = ['worth_exploring', 'maybe', 'skip'] as const;
export const inboxVerdictSchema = z.enum(INBOX_VERDICTS);
export type InboxVerdict = z.infer<typeof inboxVerdictSchema>;

export const INBOX_REMOTE_FROM_GERMANY_VALUES = [
  'allowed',
  'not_allowed',
  'unknown',
] as const;
export const inboxRemoteFromGermanySchema = z.enum(
  INBOX_REMOTE_FROM_GERMANY_VALUES,
);
export type InboxRemoteFromGermany = z.infer<
  typeof inboxRemoteFromGermanySchema
>;

export const VACANCY_DECISIONS = ['new', 'saved', 'dismissed'] as const;
export const vacancyDecisionSchema = z.enum(VACANCY_DECISIONS);
export type VacancyDecision = z.infer<typeof vacancyDecisionSchema>;

export const vacancyDecisionRecordSchema = z.strictObject({
  recordId: z.string().min(1),
  decision: vacancyDecisionSchema,
  updatedAt: z.iso.datetime(),
});
export type VacancyDecisionRecord = z.infer<typeof vacancyDecisionRecordSchema>;

export const vacancyDecisionRequestSchema = z.strictObject({
  decision: vacancyDecisionSchema,
});
export type VacancyDecisionRequest = z.infer<
  typeof vacancyDecisionRequestSchema
>;

export const inboxVacancyItemSchema = z.strictObject({
  recordId: z.string().min(1),
  datasetId: z.uuid(),
  source: sourceKeySchema,
  sourceName: z.string().min(1),
  title: z.string().min(1),
  employerName: z.string().min(1),
  employerLocation: z.string().nullable(),
  remoteFromGermany: inboxRemoteFromGermanySchema,
  statedLanguages: z.string().nullable(),
  employmentTypes: z.array(z.string()).readonly(),
  seniority: z.array(z.string()).readonly(),
  publishedAt: z.string().nullable(),
  observedAt: z.string().min(1),
  externalUrl: z.string().nullable(),
  descriptionText: z.string().nullable(),
  verdict: inboxVerdictSchema,
  decision: vacancyDecisionSchema.default('new'),
  technicalFit: rankingDecisionsResultSchema.shape.technical,
  eligibilityAssessment: rankingDecisionsResultSchema.shape.eligibility,
  reasonCode: rankingDecisionsResultSchema.shape.reason,
  modelInterpretation: z.string().min(1),
  blockers: z.array(z.string()).readonly(),
  uncertainties: z.array(z.string()).readonly(),
  sourceQuotes: z.array(z.string()).readonly(),
  rankedAtMs: z.int().min(0),
});

export type InboxVacancyItem = z.infer<typeof inboxVacancyItemSchema>;

export const inboxSnapshotSchema = z.strictObject({
  latestRun: workerRunSummarySchema.nullable(),
  items: z.array(inboxVacancyItemSchema).readonly(),
  limit: z.int().min(1).max(INBOX_MAX_LIMIT),
  truncated: z.boolean(),
  skippedOrphanCount: z.int().min(0),
  skippedMalformedCount: z.int().min(0),
});

export type InboxSnapshot = z.infer<typeof inboxSnapshotSchema>;

export function deriveInboxVerdict(
  accepted: RankingDecisionsResult,
): InboxVerdict {
  if (
    accepted.eligibility === 'conflict' ||
    accepted.technical === 'unrelated' ||
    accepted.reason === 'hard_conflict' ||
    accepted.reason === 'outside_scope'
  ) {
    return 'skip';
  }
  if (
    accepted.technical === 'direct' &&
    accepted.eligibility === 'no_conflict' &&
    accepted.reason !== 'experience_gap'
  ) {
    return 'worth_exploring';
  }
  return 'maybe';
}
