import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
  screeningVacancyInputSchema,
  type ScreeningAllowance,
} from '@job-scout/core';
import { createScreeningRepository } from '@job-scout/firestore';
import { expect, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { runDurableScreeningEvaluation } from '../../durable-evaluation.ts';
import { evaluationEmulator } from '../b1/evaluation-emulator.ts';
import { workerGroqListener } from '../b1/groq-listener.ts';

export const rankingVersion = 'ranking-v1';
export const syntheticCredential = 'synthetic-ranking-loopback-credential';
export const asOf = '2026-04-04T12:00:00.000Z';
export const knownCharge = {
  requests: 1,
  inputTokens: 442,
  completionTokens: 78,
  combinedTokens: 520,
};
const utc = Date.parse(asOf);
const scopeId = 'synthetic-ranking-provider-window';
const ledgerGeneration = 'synthetic-ranking-provider-generation';
const route = {
  model: 'openai/gpt-oss-120b',
  maxInputTokens: 7_000,
  maxCompletionTokens: 1_200,
};
const pins = {
  instruction: 'early-m3-ranking-v1',
  instructionSha256:
    '30d9b64a9af199ee4faf6f7a07409fe947d14e8de5e1807439f3c15d01faec80',
  renderer: 'ranking-profile-text-v1',
  wire: 'ranking-singleton-wire-v1',
  serializer: 'ranking-groq-json-v1',
  verifier: 'ranking-response-verifier-v1',
  compatibility: 'ranking-exact-compatibility-v1',
};
const limit = {
  requests: 4,
  inputTokens: 28_000,
  completionTokens: 4_800,
  combinedTokens: 32_800,
};

export const example = z
  .object({
    profile: candidateProfileSchema,
    vacancy: screeningVacancyInputSchema,
    oracle: z.object({
      instruction: z.string(),
      user: z.record(z.string(), z.unknown()),
      post: z.record(z.string(), z.unknown()),
    }),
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

export function exactPost(): Buffer {
  const user = JSON.stringify(example.oracle.user);
  const bytes = JSON.stringify(
    JSON.parse(
      JSON.stringify(example.oracle.post),
      (_key: string, value: unknown): unknown => {
        if (value === '<instruction>') {
          return example.oracle.instruction;
        }
        if (value === '<user-message>') {
          return user;
        }
        return value;
      },
    ),
  );
  return Buffer.from(bytes);
}

export function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function reply(content: string | null, refusal: string | null = null) {
  return JSON.stringify({
    id: 'synthetic-controlled-ranking',
    object: 'chat.completion',
    model: route.model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal },
      },
    ],
    usage: {
      prompt_tokens: 442,
      completion_tokens: 78,
      total_tokens: 520,
      completion_tokens_details: { reasoning_tokens: 51 },
    },
  });
}

export const rank = {
  id: 'p1',
  score: 82,
  reason:
    'Building and maintaining TypeScript APIs matches the stated backend experience.',
};

function allowance(requests: number): ScreeningAllowance {
  const balances = [
    { id: 'rank-parent-requests', unit: 'requests', remaining: requests },
    {
      id: 'rank-model-input',
      unit: 'inputTokens',
      remaining: limit.inputTokens,
    },
    {
      id: 'rank-model-generation',
      unit: 'completionTokens',
      remaining: limit.completionTokens,
    },
    {
      id: 'rank-parent-combined',
      unit: 'combinedTokens',
      remaining: limit.combinedTokens,
    },
  ] as const;
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: utc,
    meters: balances.map((meter) => ({
      ...meter,
      startsAtMs: utc - 1,
      endsAtMs: utc + 900_000,
    })),
  };
}

export function invoke(command: unknown, controls: unknown): Promise<unknown> {
  // The ranking manifest is an external boundary. The baseline overloads list the
  // historical family only, so pass the candidate manifest without coercing it.
  const outcome: unknown = Reflect.apply(
    runDurableScreeningEvaluation,
    undefined,
    [command, controls],
  );
  return Promise.resolve(outcome);
}

export async function rankingFixture(
  handle: Parameters<typeof workerGroqListener>[0],
  {
    requests = 4,
    vacancy = example.vacancy,
    caseId = 'synthetic-backend',
  } = {},
) {
  const { target, db } = await evaluationEmulator();
  const server = await workerGroqListener(handle, () => undefined);
  const inputs = {
    schemaVersion: rankingVersion,
    cohort: 'synthetic',
    revision: 'issue-41-synthetic-inputs',
    asOf,
    cases: [{ caseId, vacancy }],
  };
  let elapsed = 0;
  let applicable = true;
  const time = { now: () => elapsed, utcNow: () => utc + elapsed };
  function repository() {
    const repo = createScreeningRepository(target, {
      ...time,
      signal: new AbortController().signal,
    });
    onTestFinished(() => repo.dispose());
    return repo;
  }
  const repo = repository();
  expect(
    await repo.recoverAllowance({
      operationId: 'enroll-ranking-ci',
      allowance: allowance(requests),
      verify: () => Promise.resolve(true),
    }),
  ).toMatchObject({ kind: 'confirmed' });
  const readInputs = vi.fn(() =>
    Promise.resolve({ profile: example.profile, inputs }),
  );
  const loadCredential = vi.fn(() => Promise.resolve(syntheticCredential));
  const verifyTarget = vi.fn(() => Promise.resolve(target));
  const verifyApplicability = vi.fn(() => Promise.resolve(applicable));
  const waits: number[] = [];
  function campaign(
    campaignId: string,
    profile = example.profile,
    catalog = inputs,
  ) {
    const identity = getCandidateProfileIdentity(profile);
    if (identity.kind !== 'ok') {
      throw new Error('Expected a valid synthetic campaign profile');
    }
    const manifest = {
      schemaVersion: rankingVersion,
      cohort: 'synthetic',
      datasetId: target.datasetId,
      campaignId,
      profile: route,
      profileDigest: identity.value.sha256,
      inputDigest: hashIngestionJson(catalog),
      labelManifestDigest: digest('sealed independent synthetic references'),
      pins,
    };
    const command = {
      manifest,
      target: 'evaluation',
      logicalCommandId: campaignId + '-command',
      commandLimit: limit,
    };
    const capability = {
      schemaVersion: rankingVersion,
      role: 'evaluation' as const,
      mode: 'controlled_offline',
      freeOnly: true,
      datasetId: target.datasetId,
      campaignId,
      profile: route,
      scopeId,
      ledgerGeneration,
      validFromMs: utc - 1_000,
      expiresAtMs: utc + 780_000,
      campaignDigest: hashIngestionJson([
        'ranking-controlled-evaluation-v1',
        manifest,
      ]),
    };
    function effects() {
      const signal: AbortSignal = new AbortController().signal;
      return {
        ...time,
        signal,
        offlineTransport: server.transport,
        readInputs:
          profile === example.profile && catalog === inputs
            ? readInputs
            : () => Promise.resolve({ profile, inputs: catalog }),
        loadCredential,
        verifyTarget,
        verifyApplicability,
        verifyCapability: () => Promise.resolve(capability),
        wait(delayMs: number, signal: AbortSignal) {
          signal.throwIfAborted();
          waits.push(delayMs);
          elapsed += delayMs;
          return Promise.resolve();
        },
      };
    }
    return { command, capability, effects, catalog };
  }
  return {
    db,
    target,
    server,
    repo,
    repository,
    readInputs,
    loadCredential,
    verifyTarget,
    caseId,
    inputs,
    waits,
    campaign,
    advance(ms: number) {
      elapsed += ms;
    },
    invalidate() {
      applicable = false;
    },
    balance: () => repo.readAllowance(scopeId),
  };
}
