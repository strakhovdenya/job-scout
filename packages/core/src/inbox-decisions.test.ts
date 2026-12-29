import {
  VACANCY_DECISIONS,
  inboxVacancyItemSchema,
  vacancyDecisionRecordSchema,
  vacancyDecisionRequestSchema,
  vacancyDecisionSchema,
} from './index.ts';
import { describe, expect, it } from 'vitest';

const BASE_INBOX_ITEM = {
  recordId: '1'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'jobicy',
  sourceName: 'Jobicy',
  title: 'Senior TypeScript Engineer',
  employerName: 'Nordic Cloud GmbH',
  employerLocation: 'Berlin, Germany',
  remoteFromGermany: 'allowed',
  statedLanguages: 'English fluent',
  employmentTypes: ['Full-time'],
  seniority: ['Senior'],
  publishedAt: '2026-12-27T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/101',
  descriptionText: 'Remote across Germany and EU.',
  verdict: 'worth_exploring',
  technicalFit: 'direct',
  eligibilityAssessment: 'no_conflict',
  reasonCode: 'direct_alignment',
  modelInterpretation:
    'Direct alignment with explicit Germany remote eligibility.',
  blockers: [],
  uncertainties: [],
  sourceQuotes: ['Remote across Germany and EU.'],
  rankedAtMs: 1_766_916_200_000,
} as const;

describe('vacancy decision contracts', () => {
  it('validates vacancy decision records and request payloads', () => {
    expect(VACANCY_DECISIONS).toEqual(['new', 'saved', 'dismissed']);

    for (const decision of ['new', 'saved', 'dismissed'] as const) {
      expect(vacancyDecisionSchema.parse(decision)).toBe(decision);
      expect(vacancyDecisionRequestSchema.parse({ decision })).toEqual({
        decision,
      });
      expect(
        vacancyDecisionRecordSchema.parse({
          recordId: 'a'.repeat(64),
          decision,
          updatedAt: '2026-12-29T12:00:00.000Z',
        }),
      ).toEqual({
        recordId: 'a'.repeat(64),
        decision,
        updatedAt: '2026-12-29T12:00:00.000Z',
      });
    }

    // Invalid decision values and extra fields are rejected
    expect(vacancyDecisionSchema.safeParse('archived').success).toBe(false);
    expect(vacancyDecisionSchema.safeParse('').success).toBe(false);
    expect(
      vacancyDecisionRequestSchema.safeParse({
        decision: 'saved',
        userId: 'spoofed-user',
      }).success,
    ).toBe(false);
    expect(vacancyDecisionRequestSchema.safeParse({}).success).toBe(false);

    // Invalid decision record fields are rejected
    expect(
      vacancyDecisionRecordSchema.safeParse({
        recordId: '',
        decision: 'saved',
        updatedAt: '2026-12-29T12:00:00.000Z',
      }).success,
    ).toBe(false);
    expect(
      vacancyDecisionRecordSchema.safeParse({
        recordId: 'a'.repeat(64),
        decision: 'saved',
        updatedAt: 'not-a-timestamp',
      }).success,
    ).toBe(false);
    expect(
      vacancyDecisionRecordSchema.safeParse({
        recordId: 'a'.repeat(64),
        decision: 'saved',
        updatedAt: '2026-12-29T12:00:00.000Z',
        extraField: true,
      }).success,
    ).toBe(false);

    // InboxVacancyItem defaults missing decision to 'new' and accepts persisted decisions
    const defaulted = inboxVacancyItemSchema.parse(BASE_INBOX_ITEM);
    expect(defaulted.decision).toBe('new');

    const saved = inboxVacancyItemSchema.parse({
      ...BASE_INBOX_ITEM,
      decision: 'saved',
    });
    expect(saved.decision).toBe('saved');

    expect(
      inboxVacancyItemSchema.safeParse({
        ...BASE_INBOX_ITEM,
        decision: 'unknown_state',
      }).success,
    ).toBe(false);
  });
});
