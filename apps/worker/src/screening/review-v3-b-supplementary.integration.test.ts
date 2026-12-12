import { readFileSync } from 'node:fs';
import { createScreeningAgent } from '@job-scout/agent';
import { candidateProfileSchema, hashIngestionJson } from '@job-scout/core';
import { createScreeningRepository } from '@job-scout/firestore';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  runDurableScreeningEvaluation,
  scoreDurableScreeningEvaluationV3,
  type DurableScreeningCommandV3,
  type DurableScreeningCapabilityV3,
} from './durable-evaluation.ts';
import {
  evaluationInputsSchema,
  evaluationLabelsSchema,
} from './evaluation-catalog-contracts.ts';
import { evaluationEmulator } from './test-fixtures/b1/evaluation-emulator.ts';
import { workerGroqListener } from './test-fixtures/b1/groq-listener.ts';

const version = { schemaVersion: 3 } as const;
const profile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 5000,
  maxCompletionTokens: 300,
};
const commandLimit = {
  requests: 2,
  inputTokens: 10_000,
  completionTokens: 600,
  combinedTokens: 10_600,
};
const scopeId = 'synthetic-review-evaluation';
const ledgerGeneration = 'synthetic-review-ledger';
const response = JSON.stringify({
  model: profile.model,
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: JSON.stringify({
          results: [
            {
              id: 'p1',
              outcome: 'maybe',
              links: [
                { relation: 'uncertain', profileRefs: [], refs: ['d-1'] },
              ],
              conditionRefs: [],
              critical: [],
              technical: [],
            },
          ],
        }),
      },
    },
  ],
  usage: { prompt_tokens: 250, completion_tokens: 50, total_tokens: 300 },
});

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL('../../../../fixtures/screening/' + name, import.meta.url),
      'utf8',
    ),
  );
}

function delayNativeTerminal(advance: () => void) {
  type Agent = ReturnType<typeof createScreeningAgent>;
  const target = z
    .custom<Pick<Agent, 'runAsync'>>(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        'runAsync' in value &&
        typeof value.runAsync === 'function',
    )
    .parse(
      Reflect.getPrototypeOf(createScreeningAgent({ model: profile.model })),
    );
  const run = target.runAsync;
  const spy = vi
    .spyOn(target, 'runAsync')
    .mockImplementationOnce(async function* (this: Agent, context) {
      for await (const event of run.call(this, context)) {
        if (
          event.content?.role === 'model' &&
          event.content.parts?.some(({ text }) => text)
        ) {
          advance();
        }
        yield event;
      }
    });
  onTestFinished(() => {
    spy.mockRestore();
  });
}

it.each([
  { fault: 'protocol', starts: 1, accepted: false },
  { fault: 'terminal', starts: 1, accepted: false },
  { fault: 'interrupted', starts: 2, accepted: true },
] as const)(
  'handles $fault without inventing a retry opportunity',
  async ({ fault, starts, accepted }) => {
    const { target, db } = await evaluationEmulator();
    const inputs = evaluationInputsSchema.parse(fixture('tuning.inputs.json'));
    const labels = evaluationLabelsSchema.parse(fixture('tuning.labels.json'));
    const candidate = candidateProfileSchema.parse(fixture('profile.json'));
    const selected = inputs.cases[0];
    if (!selected) {
      throw new Error('Missing fixture case');
    }
    let elapsed = 0;
    let received = 0;
    const utc = Date.parse(inputs.asOf);
    const controls = {
      now: () => elapsed,
      utcNow: () => utc + elapsed,
      signal: new AbortController().signal,
    };
    const server = await workerGroqListener(
      ({ response: reply }) => {
        received += 1;
        if (received === 1 && fault === 'protocol') {
          reply.socket?.end('HTTP/1.1 invalid status\r\n\r\n');
        } else if (received === 1 && fault === 'interrupted') {
          reply.writeHead(200, { 'content-length': 300 });
          reply.write('truncated');
          reply.socket?.end();
        } else {
          reply.end(response);
        }
        return Promise.resolve();
      },
      () => undefined,
    );
    const repository = createScreeningRepository(target, controls);
    onTestFinished(() => repository.dispose());
    expect(
      await repository.recoverAllowance({
        operationId: 'enroll-review',
        verify: () => Promise.resolve(true),
        allowance: {
          scopeId,
          generation: ledgerGeneration,
          nextEligibleAtMs: utc,
          meters: [
            {
              id: 'requests',
              unit: 'requests',
              startsAtMs: utc,
              endsAtMs: utc + 600_000,
              remaining: 5,
            },
            {
              id: 'tokens',
              unit: 'combinedTokens',
              startsAtMs: utc,
              endsAtMs: utc + 600_000,
              remaining: 30_000,
            },
          ],
        },
      }),
    ).toMatchObject({ kind: 'confirmed' });
    const campaignId = 'synthetic-review-' + fault;
    const command: DurableScreeningCommandV3 = {
      target: 'evaluation',
      logicalCommandId: campaignId + '-command',
      commandLimit,
      manifest: {
        ...version,
        campaignId,
        profile,
        datasetId: target.datasetId,
        cohort: 'tuning',
        groupSize: 1,
        orderedCaseIds: [selected.caseId],
        inputDigest: hashIngestionJson(inputs),
        labelManifestDigest: hashIngestionJson(labels),
      },
    };
    const permit: DurableScreeningCapabilityV3 = {
      ...version,
      campaignId,
      profile,
      datasetId: target.datasetId,
      role: 'evaluation',
      freeOnly: true,
      mode: 'controlled_offline',
      validFromMs: utc,
      expiresAtMs: utc + 600_000,
      scopeId,
      ledgerGeneration,
      campaignDigest: hashIngestionJson([
        'b1-controlled-evaluation-v1',
        command.manifest,
        'early-m3-screening-v3.2',
      ]),
    };
    if (fault === 'terminal') {
      delayNativeTerminal(() => {
        elapsed += 30_000;
      });
    }
    const execute = () =>
      runDurableScreeningEvaluation(command, {
        ...controls,
        readInputs: () => Promise.resolve({ profile: candidate, inputs }),
        loadCredential: () => Promise.resolve('synthetic-review-credential'),
        verifyTarget: () => Promise.resolve(target),
        verifyCapability: () => Promise.resolve(permit),
        offlineTransport: server.transport,
        wait(delay) {
          elapsed += delay;
          return Promise.resolve();
        },
      });
    const run = await execute();
    if (run.kind !== 'completed') {
      throw new Error('Expected completed synthetic run: ' + run.reason);
    }
    const { trace } = run;
    expect.soft(server.requests).toHaveLength(starts);
    expect.soft(server.starts).toHaveLength(starts);
    expect.soft(trace.cases[0]?.disposition === 'accepted').toBe(accepted);
    const first = trace.attempts[0];
    expect(first?.receipt?.completion).toBe(
      fault === 'terminal' ? 'evidenced' : 'unproven',
    );
    if (fault === 'interrupted') {
      if (!first?.metering) {
        throw new Error('Missing accounting on interrupted response');
      }
      const notes = {
        ...version,
        campaignDigest: permit.campaignDigest,
        cases: [],
      };
      expect(scoreDurableScreeningEvaluationV3(trace, labels, notes).kind).toBe(
        'scored',
      );
      expect(
        scoreDurableScreeningEvaluationV3(
          {
            ...trace,
            attempts: [
              {
                ...first,
                metering: {
                  ...first.metering,
                  effectiveDebit: {
                    ...first.metering.effectiveDebit,
                    combinedTokens: 0,
                  },
                },
              },
              ...trace.attempts.slice(1),
            ],
          },
          labels,
          notes,
        ).kind,
      ).toBe('refused');

      const registrations = db
        .collection('screeningOperations')
        .where('value.transition', '==', 'registered');
      const before = (await registrations.get()).size;
      expect(before).toBe(1);
      expect(await execute()).toMatchObject({
        kind: 'completed',
        trace: { cases: [{ disposition: 'accepted' }] },
      });
      expect((await registrations.get()).size).toBe(before);

      const [work] = (await db.collection('screeningWork').get()).docs;
      if (!work) {
        throw new Error('Missing accepted work');
      }
      await work.ref.update('accepted.decision.technical', [
        {
          name: 'React',
          role: 'responsibility',
          requirement: 'unspecified',
          polarity: 'affirmed',
          ref: 'd-1',
        },
      ]);
      expect(await execute()).toMatchObject({
        kind: 'completed',
        trace: { cases: [{ disposition: 'missing', work: null }] },
      });
      expect(server.requests).toHaveLength(starts);
    }
  },
  60_000,
);
