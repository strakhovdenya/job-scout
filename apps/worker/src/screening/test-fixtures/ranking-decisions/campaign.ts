import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
  screeningVacancyInputSchema,
  type ScreeningAllowance,
} from '@job-scout/core';
import { z } from 'zod';

export const version = 'ranking-gemini-decisions-v1';
export const authority = 'generativelanguage.googleapis.com';
export const endpoint = 'https://' + authority + '/v1beta/decisions';
export const scopeId = 'synthetic-evaluation-gemini-scope';
export const ledgerGeneration = 'synthetic-evaluation-gemini-generation';
export const syntheticKey = 'synthetic-controlled-credential';
export const datasetId = '79c9e6d8-bdcb-4805-b3fb-d98ae84eaa94';
export const asOf = '2026-04-04T12:00:00.000Z';
export const utc = Date.parse(asOf);
export const caseId = 'synthetic-decisions-backend';
export const example = z
  .object({
    profile: candidateProfileSchema,
    vacancy: screeningVacancyInputSchema,
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          '../../../../../../packages/core/src/test-fixtures/ranking/example.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );
const oracle = z
  .object({
    model: z.literal('gemini-decision-2'),
    input: z.unknown(),
    questions: z.record(z.string(), z.unknown()),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          '../../../../../../packages/core/src/test-fixtures/ranking-decisions/request.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );
const rubric = z
  .object({ criteria: z.array(z.string()) })
  .parse(oracle.questions['p1-priority-b']).criteria;
const replyFixture = z
  .object({
    answers: z.record(z.string(), z.record(z.string(), z.unknown())),
    usage: z.record(z.string(), z.number()),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          '../../../../../../packages/agent/src/test-fixtures/ranking-decisions/response.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );

export const exactPost = Buffer.from(
  JSON.stringify({ ...oracle, input: JSON.stringify(oracle.input) }),
);
export const rank = {
  id: 'p1',
  rawScore: 3.74609375,
  priority: 74.921875,
  technical: 'direct',
  eligibility: 'uncertain',
  reason: 'experience_gap',
  excerpt: { choice: 'sentence_2', span: [1, 49, 80] },
};
export const charge = {
  requests: 1,
  inputTokens: 9256,
  completionTokens: 0,
  combinedTokens: 9256,
};
export const usage = {
  requests: 1,
  inputTokens: 871,
  completionTokens: 0,
  combinedTokens: 871,
};
export const limit = {
  requests: 4,
  inputTokens: 4 * (64 * 1024 + 762),
  completionTokens: 0,
  combinedTokens: 4 * (64 * 1024 + 762),
};
const route = {
  model: oracle.model,
  maxInputTokens: 64 * 1024 + 762,
  maxCompletionTokens: 0,
};
export const meterBinding = {
  providerProjectId: 'synthetic-unbilled-gemini-project',
  model: route.model,
  endpoint,
};
const pins = {
  renderer: 'ranking-profile-text-v1',
  projection: 'ranking-decisions-input-v1',
  template: 'ranking-decision-2-variant-b-v1',
  templateSha256:
    '591e1a11c03e974a5cf60b63cd29afe27adc821c8742aacca41bb29352804759',
  serializer: 'ranking-decisions-json-v1',
  verifier: 'ranking-decisions-verifier-v1',
  compatibility: 'ranking-decisions-compatibility-v1',
};

export function sha(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function reply() {
  const priority = {
    ...replyFixture.answers['p1-priority-b'],
    legend: Object.fromEntries(rubric.entries()),
  };
  return JSON.stringify({
    ...replyFixture,
    answers: { ...replyFixture.answers, 'p1-priority-b': priority },
  });
}

export function campaign(
  campaignId: string,
  profile = example.profile,
  vacancy = example.vacancy,
) {
  const inputs = {
    schemaVersion: version,
    cohort: 'synthetic',
    revision: 'issue-45-synthetic-inputs',
    asOf,
    cases: [{ caseId, vacancy }],
  };
  const identity = getCandidateProfileIdentity(profile);
  if (identity.kind !== 'ok') {
    throw new Error('Invalid synthetic campaign profile');
  }
  const manifest = {
    schemaVersion: version,
    cohort: 'synthetic',
    datasetId,
    campaignId,
    profile: route,
    profileDigest: identity.value.sha256,
    inputDigest: hashIngestionJson(inputs),
    labelManifestDigest: sha('sealed synthetic reference design'),
    pins,
  };
  return {
    command: {
      manifest,
      target: 'evaluation',
      logicalCommandId: campaignId + '-command',
      commandLimit: limit,
    },
    capability: {
      schemaVersion: version,
      role: 'evaluation',
      mode: 'controlled_offline',
      freeOnly: true,
      datasetId,
      campaignId,
      profile: route,
      scopeId,
      ledgerGeneration,
      meterBinding,
      validFromMs: utc - 1000,
      expiresAtMs: utc + 3_600_000,
      campaignDigest: hashIngestionJson([version, manifest]),
    },
    inputs,
    profile,
  };
}

export function openingAllowance(requests: number): ScreeningAllowance {
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: utc,
    meters: (
      [
        { id: 'requests-minute', unit: 'requests', remaining: requests },
        { id: 'requests-day', unit: 'requests', remaining: requests },
        {
          id: 'input-minute',
          unit: 'inputTokens',
          remaining: limit.inputTokens,
        },
        {
          id: 'combined-grant',
          unit: 'combinedTokens',
          remaining: limit.combinedTokens,
          localAuthorizationCeiling: limit.combinedTokens,
          localAuthorizationId: 'synthetic-finite-grant',
        },
      ] as const
    ).map((meter) => ({
      ...meter,
      startsAtMs: utc - 1,
      endsAtMs: utc + 900_000,
    })),
  };
}
