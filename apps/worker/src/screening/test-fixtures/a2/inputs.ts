import {
  deriveRecordId,
  type ModelScreeningResultV2,
  type VacancyObservation,
} from '@job-scout/core';
import type { ScriptStep } from '@job-scout/agent';
import type { EvaluationInputsV1 } from '../../evaluate.ts';

const asOf = '2026-04-04T12:00:00.000Z';
const observedAt = '2026-04-03T08:30:00.000Z';
const header = {
  cohort: 'tuning',
  revision: 'synthetic-a2-operational',
} as const;

const drivingDuty =
  'Your sole primary duties are loading cargo and driving a delivery truck.';
const vacancies = [
  {
    caseId: 'data-mapping',
    text: 'Write source mappings and validate imported records. SQL experience is preferred.',
  },
  {
    caseId: 'sales-support',
    text: 'Respond to sales enquiries. Some work may involve documenting data exports.',
  },
  {
    caseId: 'repair-support',
    text: 'Repair inspection instruments and record calibration readings.\n\nThe role may also maintain an inventory integration.',
  },
  {
    caseId: 'glass-fitting',
    text: 'Fit and seal replacement window panes. Some shifts may involve maintaining the fitting records integration.',
  },
  {
    caseId: 'api-maintenance',
    text: 'Maintain HTTP endpoints for internal subscriptions.',
  },
  {
    caseId: 'late-start',
    text: 'Build Node.js services for stock reconciliation.',
  },
  {
    caseId: 'file-transform',
    text: 'Transform support files for the weekly import.',
  },
  { caseId: 'cargo-driving', text: drivingDuty },
];

function observation(externalId: string, text: string): VacancyObservation {
  return {
    identity: {
      source: 'jobicy',
      externalId,
      recordId: deriveRecordId('jobicy', externalId),
    },
    origin: {
      sourceName: 'Synthetic A2 operational catalog',
      listingUrl: null,
      attributionUrl: 'https://a2-operations.example/catalog',
      policyRevision: 'synthetic-1',
      runId: '187e9810-e439-4abd-a11d-20e20f806cb8',
    },
    observedAt,
    publishedAt: null,
    sourceUpdatedAt: null,
    expiresAt: null,
    diagnostics: [],
    content: {
      title: 'Synthetic position ' + externalId,
      employerName: 'Synthetic operations employer',
      sourceEmployerKey: null,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: text,
        text,
      },
      workLocation: { kind: 'unknown' },
      timezones: { kind: 'unknown' },
      employerCountry: { kind: 'unknown' },
      postingLanguage: { kind: 'unknown' },
      requiredLanguages: { kind: 'unknown' },
      contractualEligibility: { kind: 'unknown' },
      employmentTypes: null,
      seniority: null,
      locationText: null,
      application: {
        destination: null,
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
  };
}

export const inputs: EvaluationInputsV1 = {
  ...header,
  schemaVersion: 1,
  asOf,
  cases: vacancies.map(({ caseId, text }, index) => ({
    caseId,
    vacancy: {
      revision: 1,
      observation: observation(String(981400 + index), text),
    },
    statusEligible: true,
    eligibleAt:
      caseId === 'cargo-driving' ? '2026-04-03T08:00:00.000Z' : observedAt,
    dueAt: caseId === 'late-start' ? '2026-04-04T12:00:00.001Z' : observedAt,
  })),
};

function reply(
  outcome: ModelScreeningResultV2['outcome'],
  reason: ModelScreeningResultV2['reasons'][number],
  claims: Partial<Pick<ModelScreeningResultV2, 'technical' | 'languages'>> = {},
): ScriptStep {
  const wire: ModelScreeningResultV2 = {
    outcome,
    reasons: [reason],
    technical: [],
    languages: [],
    eligibility: [],
    ...claims,
  };
  return { kind: 'text', delayMs: 0, text: JSON.stringify(wire), usage: null };
}

const quotes = (quote: string) =>
  [{ field: 'description', segmentId: 'd-1', quote }] as const;
const steps: readonly (readonly [string, ScriptStep])[] = [
  [
    'data-mapping',
    reply(
      'worth_exploring',
      {
        kind: 'positive_match',
        directionId: 'integration',
        summary: 'The mapping work fits the active integration direction.',
        evidence: quotes(
          'Write source mappings and validate imported records.',
        ),
      },
      {
        technical: [
          {
            technology: 'SQL',
            role: 'qualification',
            requirement: 'preferred',
            polarity: 'affirmed',
            evidence: quotes('SQL experience is preferred.'),
          },
        ],
      },
    ),
  ],
  [
    'sales-support',
    reply(
      'maybe',
      {
        kind: 'uncertainty',
        directionId: null,
        summary: 'The scope of data export work is uncertain.',
        evidence: quotes('Some work may involve documenting data exports.'),
      },
      {
        languages: [
          {
            language: 'German',
            level: 'C1',
            wording: 'German C1',
            polarity: 'affirmed',
            requirement: 'required',
            evidence: quotes('Respond to sales enquiries.'),
          },
        ],
      },
    ),
  ],
  [
    'repair-support',
    reply('skip', {
      kind: 'negative_relevance',
      directionId: null,
      summary: 'The primary duty is instrument repair.',
      evidence: quotes(
        'Repair inspection instruments and record calibration readings.',
      ),
    }),
  ],
  [
    'glass-fitting',
    reply('skip', {
      kind: 'negative_relevance',
      directionId: null,
      summary: 'The posting is for selling replacement glass.',
      evidence: quotes('Sell replacement panes at the counter.'),
    }),
  ],
  [
    'api-maintenance',
    { kind: 'failure', delayMs: 0, detail: 'SYNTHETIC_OFFLINE_FAILURE' },
  ],
  [
    'late-start',
    reply('worth_exploring', {
      kind: 'positive_match',
      directionId: 'backend',
      summary: 'Building backend services fits the active direction.',
      evidence: quotes('Build Node.js services for stock reconciliation.'),
    }),
  ],
  ['file-transform', { kind: 'text', delayMs: 0, text: '{', usage: null }],
  [
    'cargo-driving',
    reply('skip', {
      kind: 'negative_relevance',
      directionId: null,
      summary: 'The vacancy explicitly restricts the job to delivery work.',
      evidence: quotes(drivingDuty),
    }),
  ],
];

export const scripts = {
  ...header,
  schemaVersion: 2,
  cases: steps.map(([caseId, step]) => ({
    caseId,
    script: { schemaVersion: 2 as const, steps: [step] },
  })),
} as const;
