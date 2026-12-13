import { readFileSync } from 'node:fs';
import {
  prepareRankingInputV1,
  rankingPins,
  rankingVersion,
  screeningVacancyInputSchema,
} from '@job-scout/core';
import { expect, it, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningMutation,
  type ScreeningTarget,
} from '../../../index.ts';
import { withFixtureTarget } from '../../../ingestion/test-fixtures/fixture-target.ts';
import { transactionFaults } from '../../../ingestion/test-fixtures/transaction-io.ts';

function confirmed<T>(result: ScreeningMutation<T>): T {
  if (result.kind !== 'confirmed') {
    throw new Error('Expected confirmed synthetic repository operation');
  }
  return result.value;
}

it('reads retained ranking debits from an independent repository after settlement acknowledgement loss', async () => {
  const config = withFixtureTarget(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());

  const target: ScreeningTarget = {
    config,
    datasetId: '4a04a71f-0c0c-49dd-aedd-8006ea89ace0',
    role: 'fixtures',
    store: {
      processId: 'ranking-readback',
      volumeId: 'ranking-readback',
      hubUrl: 'http://127.0.0.1:4400',
      continuity: 'current',
    },
  };
  const utc = Date.parse('2026-04-04T12:00:00.000Z');
  const controls = {
    now: () => 0,
    utcNow: () => utc,
    signal: new AbortController().signal,
  };
  const faults = transactionFaults(db);
  const repository = createScreeningRepository(target, {
    ...controls,
    io: faults.seam,
  });
  onTestFinished(() => repository.dispose());

  const scopeId = 'synthetic-ranking-readback';
  const ledgerGeneration = 'synthetic-window';
  const limit = {
    requests: 4,
    inputTokens: 28_000,
    completionTokens: 4_800,
    combinedTokens: 32_800,
  };
  const charge = {
    requests: 1,
    inputTokens: 7_000,
    completionTokens: 1_200,
    combinedTokens: 8_200,
  };
  const meters = [
    { unit: 'requests', remaining: 4 },
    { unit: 'inputTokens', remaining: 28_000 },
    { unit: 'completionTokens', remaining: 4_800 },
    { unit: 'combinedTokens', remaining: 32_800 },
  ] as const;
  confirmed(
    await repository.recoverAllowance({
      operationId: 'enroll',
      allowance: {
        scopeId,
        generation: ledgerGeneration,
        nextEligibleAtMs: utc,
        meters: meters.map((meter) => ({
          ...meter,
          id: meter.unit,
          startsAtMs: utc - 1,
          endsAtMs: utc + 900_000,
        })),
      },
      verify: () => Promise.resolve(true),
    }),
  );
  const lease = confirmed(
    await repository.acquire({
      operationId: 'acquire',
      ownerToken: 'owner',
      logicalCommandId: 'command',
      commandLimit: limit,
    }),
  );
  const example: unknown = JSON.parse(
    readFileSync(
      new URL(
        '../../../../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  if (
    !example ||
    typeof example !== 'object' ||
    !('profile' in example) ||
    !('vacancy' in example)
  ) {
    throw new Error('Expected the normative ranking fixture');
  }
  const input = prepareRankingInputV1(example.profile, {
    ...screeningVacancyInputSchema.parse(example.vacancy),
    datasetId: target.datasetId,
    campaignId: 'ranking-readback',
    caseId: 'synthetic-backend',
  });
  if (input.kind !== 'ok') {
    throw new Error('Expected the normative synthetic input');
  }
  const request = {
    captureSha256:
      '5255a8f83c91cbfe3c8289d88f37d2d907d3b7f831a79e25fcbc29286922d4dc',
    captureBytes: 6_098,
    bodySha256:
      'd6e5a83b54e89f8fb4ebda611f5a474f2ac100599415ebde12358e516121728f',
    bodyBytes: 6_239,
    descriptorSha256:
      'ab24b90e59840b65a73a9b300866337abc93c1e82d73e6ef915610bd04540f93',
  };
  const identity = {
    ...input.value.identity,
    instructionVersion: rankingPins.instruction,
    instructionSha256: rankingPins.instructionSha256,
    wireVersion: rankingPins.wire,
    serializerVersion: rankingPins.serializer,
    verifierVersion: rankingPins.verifier,
    compatibilityVersion: rankingPins.compatibility,
    descriptorSha256: request.descriptorSha256,
  };
  const work = { schemaVersion: rankingVersion, identity } as const;
  confirmed(
    await repository.registerWork({
      ...work,
      lease,
      operationId: 'register',
      rankingInputText: input.value.rankingInputText,
    }),
  );
  const authority = {
    schemaVersion: rankingVersion,
    lease,
    request,
    participant: { identity, localId: 'p1' },
    scopeId,
    ledgerGeneration,
  } as const;
  const reservation = confirmed(
    await repository.claimAndReserve({
      ...authority,
      operationId: 'reserve',
      charge,
    }),
  );
  if (!reservation.attemptId) {
    throw new Error('Expected a durable attempt');
  }
  const attempt = {
    ...authority,
    attemptId: reservation.attemptId,
    expectedCharge: charge,
  };
  confirmed(
    await repository.markDispatchAuthorized({
      ...attempt,
      operationId: 'authorize',
    }),
  );
  expect(await repository.confirmDispatch(attempt)).toBe(true);

  faults.enable('lose_ack');
  faults.makeReadbackUnavailable();
  expect(
    await repository.settleAttempt({
      ...attempt,
      operationId: 'settle',
      observation: null,
      receipt: {
        delivery: 'possible',
        observedStart: false,
        completion: 'unproven',
        envelope: null,
        disposition: 'transport_failure',
        terminal: 'unproven',
        metering: {
          kind: 'contradictory',
          exact: {},
          lowerBound: { requests: 1, inputTokens: 8_001 },
          unrepresentable: [],
        },
      },
    }),
  ).toEqual({ kind: 'uncertain' });
  expect(await repository.readAllowance(scopeId)).toBeNull();

  const restarted = createScreeningRepository(target, controls);
  onTestFinished(() => restarted.dispose());
  const allowance = await restarted.readAllowance(scopeId);
  expect(allowance).not.toBeNull();
  expect(
    allowance?.meters.map(({ unit, remaining }) => [unit, remaining]),
  ).toEqual([
    ['requests', 3],
    ['inputTokens', 19_999],
    ['completionTokens', 3_600],
    ['combinedTokens', 24_600],
  ]);
  expect(await restarted.readCase(work)).toMatchObject({
    accepted: null,
    attempts: [
      {
        id: attempt.attemptId,
        state: 'settled',
        metering: {
          effectiveDebit: {
            requests: 1,
            inputTokens: 8_001,
            completionTokens: 1_200,
            combinedTokens: 8_200,
          },
        },
      },
    ],
  });
});
