import { readFileSync } from 'node:fs';
import {
  deriveRecordId,
  candidateProfileSchema,
  type Result,
  type ScreeningCriticalClaimV3,
  type ScreeningMemberV3,
  type ScreeningOutcome,
} from '@job-scout/core';
import type {
  DecisionLabel,
  EvaluationInputsV1,
  EvaluationLabelsV1,
} from '../../evaluation-catalog-contracts.ts';
import type {
  EvaluationAdjudicationV3,
  EvaluationGroupV3,
} from '../../evaluation-v3.ts';
import { inputs as historicalInputs } from '../a2/inputs.ts';

export function accepted<T>(result: Result<T>): T {
  if (result.kind !== 'ok') {
    throw new Error('Rejected test data: ' + result.problem.code);
  }
  return result.value;
}

const profileInput: unknown = JSON.parse(
  readFileSync(
    new URL(
      '../../../../../../fixtures/screening/profile.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
export const profile = candidateProfileSchema.parse(profileInput);
const firstCase = historicalInputs.cases[0];
if (!firstCase) {
  throw new Error('Missing historical observation template');
}
const template = firstCase;
const header = { cohort: 'tuning', revision: 'v3-development' } as const;
const api = 'Build HTTP APIs in Node.js.';
const typing = 'TypeScript is required.';
const orchestration = 'Kubernetes is preferred.';
const database = 'SQL is not required.';
const runtime = 'Java is required for the batch service.';
const rust = 'Rust is required for low-level integrations.';
const french = 'French is preferred.';
const immigration = 'Work is permitted from Finland or Poland.';
const vacancies = {
  api: [api, typing, orchestration, database, runtime, rust],
  records: ['Catalog antique botanical labels by handwriting reference.'],
  services: ['Build internal web services and validate data imports.'],
  accounts: ['Prepare statutory accounts and reconcile the general ledger.'],
  countries: [immigration],
  language: [
    'Develop REST endpoints in Node.js.',
    french,
    'EU company registration is required.',
  ],
  pending: ['Maintain the monitoring dashboard.'],
  missing: ['Review warehouse integration mappings.'],
  refusal: ['Write data validation checks.'],
  deadline: ['Maintain the service adapter.'],
  transport: ['Develop a notification client.'],
  status: ['Build a data import connector.'],
  deferred: ['Maintain an embedded import tool.'],
};

type CaseId = keyof typeof vacancies;
const allCases = Object.keys(vacancies);

export function inputs(caseIds: readonly CaseId[]): EvaluationInputsV1 {
  return {
    ...header,
    schemaVersion: 1,
    asOf: historicalInputs.asOf,
    cases: caseIds.map((caseId) => {
      const externalId = String(985000 + allCases.indexOf(caseId));
      const text = vacancies[caseId].join('\n\n');
      const observation = template.vacancy.observation;
      return {
        ...template,
        caseId,
        dueAt:
          caseId === 'deferred' ? '2026-04-04T12:00:01.000Z' : template.dueAt,
        vacancy: {
          revision: 1,
          observation: {
            ...observation,
            identity: {
              source: 'jobicy',
              externalId,
              recordId: deriveRecordId('jobicy', externalId),
            },
            content: {
              ...observation.content,
              title: 'Synthetic vacancy ' + caseId,
              description: {
                coverage: 'full_as_supplied',
                format: 'text',
                original: text,
                text,
              },
            },
          },
        },
      };
    }),
  };
}

export const supported: ScreeningMemberV3 = {
  id: 'p1',
  outcome: 'worth_exploring',
  links: [
    {
      relation: 'supports',
      profileRefs: ['direction:backend', 'experience:api-production'],
      refs: ['d-1'],
    },
  ],
  conditionRefs: [],
  critical: [],
  technical: [],
};
const optionalFrench = {
  kind: 'language',
  relation: 'required',
  values: ['fr'],
  level: '',
  ref: 'd-2',
} as const;
const decisiveFinland = {
  kind: 'work_countries',
  relation: 'only',
  values: ['FI'],
  level: '',
  ref: 'd-1',
} as const;

type ReplyCase =
  'api' | 'records' | 'services' | 'accounts' | 'countries' | 'language';

export const replies: Readonly<Record<ReplyCase, ScreeningMemberV3>> = {
  api: {
    ...supported,
    technical: [
      {
        name: 'Node.js',
        role: 'responsibility',
        requirement: 'unspecified',
        polarity: 'affirmed',
        ref: 'd-1',
      },
      {
        name: 'TypeScript',
        role: 'qualification',
        requirement: 'preferred',
        polarity: 'affirmed',
        ref: 'd-2',
      },
      {
        name: 'Kubernetes',
        role: 'responsibility',
        requirement: 'preferred',
        polarity: 'affirmed',
        ref: 'd-3',
      },
      {
        name: 'SQL',
        role: 'qualification',
        requirement: 'required',
        polarity: 'affirmed',
        ref: 'd-4',
      },
      {
        name: 'Rust',
        role: 'qualification',
        requirement: 'required',
        polarity: 'affirmed',
        ref: 'd-5',
      },
    ],
  },
  records: {
    ...supported,
    id: 'p2',
    outcome: 'maybe',
    links: [
      {
        relation: 'transfers',
        profileRefs: ['direction:backend', 'experience:api-production'],
        refs: ['d-1'],
      },
      {
        relation: 'uncertain',
        profileRefs: ['direction:backend'],
        refs: ['d-1'],
      },
    ],
  },
  services: {
    ...supported,
    outcome: 'skip',
    links: [
      {
        relation: 'conflicts',
        profileRefs: ['direction:backend'],
        refs: ['d-1'],
      },
    ],
  },
  accounts: {
    ...supported,
    id: 'p2',
    links: [
      {
        relation: 'transfers',
        profileRefs: ['direction:backend', 'experience:api-production'],
        refs: ['d-1'],
      },
    ],
  },
  countries: {
    ...supported,
    outcome: 'skip',
    links: [
      { relation: 'conflicts', profileRefs: ['rule:b-country'], refs: ['d-1'] },
    ],
    critical: [decisiveFinland],
  },
  language: {
    ...supported,
    id: 'p2',
    conditionRefs: ['d-2'],
    critical: [optionalFrench],
  },
};

export function group(
  caseIds: readonly CaseId[],
  ...results: unknown[]
): EvaluationGroupV3 {
  return {
    caseIds,
    reply: {
      kind: 'completion',
      parts: [{ text: JSON.stringify({ results }) }],
    },
  };
}

const outcome: Record<CaseId, ScreeningOutcome> = {
  api: 'worth_exploring',
  records: 'maybe',
  services: 'worth_exploring',
  accounts: 'skip',
  countries: 'maybe',
  language: 'worth_exploring',
  pending: 'worth_exploring',
  missing: 'maybe',
  refusal: 'maybe',
  deadline: 'maybe',
  transport: 'maybe',
  status: 'maybe',
  deferred: 'skip',
};

const technical: DecisionLabel['technical'] = [
  {
    id: 'node',
    reference: {
      technology: 'Node.js',
      role: 'responsibility',
      requirement: 'unspecified',
      polarity: 'affirmed',
      evidence: [{ field: 'description', segmentId: 'd-1', quote: api }],
    },
  },
  {
    id: 'typing',
    reference: {
      technology: 'TypeScript',
      role: 'qualification',
      requirement: 'required',
      polarity: 'affirmed',
      evidence: [{ field: 'description', segmentId: 'd-2', quote: typing }],
    },
  },
  {
    id: 'orchestration',
    reference: {
      technology: 'Kubernetes',
      role: 'qualification',
      requirement: 'preferred',
      polarity: 'affirmed',
      evidence: [
        { field: 'description', segmentId: 'd-3', quote: orchestration },
      ],
    },
  },
  {
    id: 'database',
    reference: {
      technology: 'SQL',
      role: 'qualification',
      requirement: 'unspecified',
      polarity: 'negated',
      evidence: [{ field: 'description', segmentId: 'd-4', quote: database }],
    },
  },
  {
    id: 'java',
    reference: {
      technology: 'Java',
      role: 'qualification',
      requirement: 'required',
      polarity: 'affirmed',
      evidence: [{ field: 'description', segmentId: 'd-5', quote: runtime }],
    },
  },
  {
    id: 'rust',
    reference: {
      technology: 'Rust',
      role: 'qualification',
      requirement: 'required',
      polarity: 'affirmed',
      evidence: [{ field: 'description', segmentId: 'd-6', quote: rust }],
    },
  },
];

export function labels(caseIds: readonly CaseId[]): EvaluationLabelsV1 {
  return {
    ...header,
    schemaVersion: 1,
    cases: caseIds.map((caseId) => ({
      kind: 'decision',
      caseId,
      outcome: outcome[caseId],
      critical: caseId === 'services',
      expectedHardRuleId: null,
      measureTechnical: caseId === 'api',
      technical: caseId === 'api' ? technical : [],
    })),
  };
}

function inventedFact(actual: ScreeningCriticalClaimV3) {
  return { actual, verdict: 'fabricated' } as const;
}

// Independently reviewed fixture opinions. Execute calls receive only inputs and replies.
const opinions: Partial<
  Record<CaseId, Partial<EvaluationAdjudicationV3['cases'][number]>>
> = {
  api: {
    claims: [
      {
        actual: {
          technology: 'Node.js',
          role: 'responsibility',
          requirement: 'unspecified',
          polarity: 'affirmed',
          evidence: [{ field: 'description', segmentId: 'd-1', quote: api }],
        },
        verdict: 'correct',
        annotationId: 'node',
      },
    ],
    links: [{ index: 0, verdict: 'supported' }],
  },
  records: {
    links: [
      { index: 0, verdict: 'immaterial' },
      { index: 1, verdict: 'supported' },
    ],
  },
  services: { links: [{ index: 0, verdict: 'immaterial' }] },
  accounts: { links: [{ index: 0, verdict: 'immaterial' }] },
  countries: { criticalFacts: [inventedFact(decisiveFinland)] },
  language: {
    links: [{ index: 0, verdict: 'supported' }],
    criticalFacts: [inventedFact(optionalFrench)],
    omissions: [{ ref: 'd-3', kind: 'employment_arrangement' }],
  },
};

export function adjudication(
  caseIds: readonly CaseId[],
): EvaluationAdjudicationV3 {
  return {
    ...header,
    schemaVersion: 3,
    cases: caseIds.map((caseId) => ({
      caseId,
      claims: [],
      languageClaims: [],
      eligibilityClaims: [],
      criticalFacts: [],
      omissions: [],
      links: [],
      ...opinions[caseId],
    })),
  };
}
