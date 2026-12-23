import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FieldValue } from '@google-cloud/firestore';
import {
  getCandidateProfileIdentity,
  type ScreeningAllowance,
} from '@job-scout/core';
import { expect, it, onTestFinished } from 'vitest';
import {
  assertLocalEmulatorTarget,
  createFirestore,
  createScreeningRepository,
  probeEmulator,
  resetEmulatorDatabase,
  type ScreeningLease,
  type ScreeningRepository,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';

const schemaVersion = 'ranking-gemini-decisions-v1';
const datasetId = 'c65a771b-86a5-43d1-b501-5cc8e03eb19d';
const scopeId = 'synthetic-gemini-project-meters';
const ledgerGeneration = 'synthetic-gemini-generation';
const meterBinding = {
  providerProjectId: 'synthetic-unbilled-gemini-project',
  model: 'gemini-decision-2',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
};
const utc = Date.parse('2026-04-04T12:00:00.000Z');
const spanMap = [
  [1, 0, 48],
  [1, 49, 80],
];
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
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown) {
  if (!isRecord(value)) {
    throw new Error('Expected an object in the ranking fixture');
  }
  return value;
}

function fixture(name: string) {
  const url = new URL(
    '../../../core/src/test-fixtures/' + name,
    import.meta.url,
  );
  return record(JSON.parse(readFileSync(url, 'utf8')));
}

const oracle = fixture('ranking-decisions/request.json');
const oracleInput = record(oracle.input);
if (typeof oracleInput.profile !== 'string') {
  throw new Error('Expected the normative rendered profile');
}
const renderedProfile = oracleInput.profile;
const questions = record(oracle.questions);
const evidence = record(questions['p1-evidence']);
const { profile } = fixture('ranking/example.json');
const profileIdentity = getCandidateProfileIdentity(profile);
if (profileIdentity.kind !== 'ok') {
  throw new Error('Invalid synthetic profile in the durable fixture');
}
const fullProfileIdentity = profileIdentity.value;

function sha(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

function post(input: string, spans: readonly unknown[]) {
  const { vacancies } = record(JSON.parse(input));
  const { segments } = record(Array.isArray(vacancies) ? vacancies[0] : null);
  if (!Array.isArray(segments)) {
    throw new Error('No segments in the stored input');
  }
  const criteria = Object.fromEntries(
    spans.map((span, index) => {
      if (!Array.isArray(span) || span.length !== 3) {
        throw new Error('Expected an ordered span tuple');
      }
      const coordinates: readonly unknown[] = span;
      const [segment, start, end] = coordinates;
      if (
        typeof segment !== 'number' ||
        typeof start !== 'number' ||
        typeof end !== 'number'
      ) {
        throw new Error('Stored span does not name a projected segment');
      }
      const { text } = record(segments[segment]);
      if (typeof text !== 'string') {
        throw new Error('Stored span refers to missing text');
      }
      return ['sentence_' + String(index + 1), text.slice(start, end)];
    }),
  );
  return JSON.stringify({
    model: oracle.model,
    input,
    questions: {
      ...questions,
      'p1-evidence': {
        ...evidence,
        criteria: { ...criteria, ...record(evidence.criteria) },
      },
    },
  });
}

function work(caseId: string, rankingInputText = JSON.stringify(oracleInput)) {
  const inputSha256 = sha(rankingInputText);
  const spanMapSha256 = sha(JSON.stringify(spanMap));
  const body = post(rankingInputText, spanMap);
  const bodyBytes = Buffer.byteLength(body);
  const inputTokens = bodyBytes + 5 * 50 + 512;
  return {
    identity: {
      datasetId,
      campaignId: 'synthetic-decisions-campaign'.padEnd(128, 'x'),
      caseId: caseId.padEnd(128, 'x'),
      revision: 1,
      provenance: sha('synthetic generating revision'),
      profile: fullProfileIdentity,
      inputSha256,
      spanMapSha256,
      ...pins,
      ...meterBinding,
    },
    rankingInputText,
    spanMap,
    request: {
      ...pins,
      ...meterBinding,
      inputSha256,
      spanMapSha256,
      bodySha256: sha(body),
      bodyBytes,
    },
    charge: {
      requests: 1,
      inputTokens,
      completionTokens: 0,
      combinedTokens: inputTokens,
    },
  };
}

function call(
  repo: ScreeningRepository,
  method: keyof ScreeningRepository,
  input: unknown,
): Promise<unknown> {
  const operation: unknown = Reflect.get(repo, method);
  if (typeof operation !== 'function') {
    throw new Error('Missing public repository operation ' + method);
  }
  const result: unknown = Reflect.apply(operation, repo, [input]);
  return Promise.resolve(result);
}

const allowance: ScreeningAllowance = {
  scopeId,
  generation: ledgerGeneration,
  nextEligibleAtMs: utc,
  meters: (
    [
      { id: 'rpm', unit: 'requests', remaining: 5 },
      { id: 'rpd', unit: 'requests', remaining: 5 },
      { id: 'tpm', unit: 'inputTokens', remaining: 280_000 },
      {
        id: 'combined-grant',
        unit: 'combinedTokens',
        remaining: 280_000,
        localAuthorizationCeiling: 280_000,
        localAuthorizationId: 'synthetic-grant',
      },
    ] as const
  ).map((meter) => ({
    ...meter,
    startsAtMs: utc - 1,
    endsAtMs: utc + 900_000,
  })),
};
const limit = {
  requests: 5,
  inputTokens: 280_000,
  completionTokens: 0,
  combinedTokens: 280_000,
};

async function setup() {
  const config = withFixtureTarget(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  let elapsed = 0;
  function open(continuity: 'current' | 'reset' = 'current') {
    const repository = createScreeningRepository(
      {
        config,
        datasetId,
        role: 'fixtures',
        store: {
          processId: 'disposable-test',
          volumeId: 'disposable-test',
          hubUrl: 'http://127.0.0.1:4400',
          continuity,
        },
      },
      {
        now: () => elapsed,
        utcNow: () => utc + elapsed,
        signal: new AbortController().signal,
      },
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  const repo = open();
  const enrollment = {
    schemaVersion,
    operationId: 'enroll-gemini',
    allowance,
    meterBinding,
  };
  expect(
    await call(repo, 'recoverAllowance', {
      ...enrollment,
      verify: () => Promise.resolve(false),
    }),
  ).toMatchObject({ kind: 'refused' });
  expect(await repo.readAllowance(scopeId)).toBeNull();
  expect(
    await call(repo, 'recoverAllowance', {
      ...enrollment,
      verify: () => Promise.resolve(true),
    }),
  ).toMatchObject({ kind: 'confirmed' });
  async function acquire(id: number) {
    const result = await repo.acquire({
      operationId: 'acquire-' + String(id),
      ownerToken: 'owner-' + String(id),
      logicalCommandId: 'command-' + String(id),
      commandLimit: limit,
    });
    if (result.kind !== 'confirmed') {
      throw new Error(
        'The disposable store did not grant a lease: ' + JSON.stringify(result),
      );
    }
    return result.value;
  }
  async function balance() {
    const remaining = await repo.readAllowance(scopeId);
    if (remaining === null) {
      throw new Error('Expected the verified allowance to remain readable');
    }
    return Object.fromEntries(
      remaining.meters.map(({ id, remaining }) => [id, remaining]),
    );
  }
  return {
    db,
    repo,
    open,
    acquire,
    balance,
    advance(ms: number) {
      elapsed += ms;
    },
  };
}

type Work = ReturnType<typeof work>;
function register(
  repo: ScreeningRepository,
  lease: ScreeningLease,
  subject: Work,
  operationId: string,
) {
  const { identity, rankingInputText, spanMap } = subject;
  return call(repo, 'registerWork', {
    schemaVersion,
    lease,
    operationId,
    identity,
    rankingInputText,
    spanMap,
  });
}

function reservation(lease: ScreeningLease, subject: Work) {
  return {
    schemaVersion,
    lease,
    scopeId,
    ledgerGeneration,
    meterBinding,
    charge: subject.charge,
    participant: { identity: subject.identity, localId: 'p1' },
    request: subject.request,
  };
}

function confirmedKey(result: unknown, key: 'workKey' | 'attemptId') {
  expect(
    result,
    'Durable registration or authorization: ' + JSON.stringify(result),
  ).toMatchObject({ kind: 'confirmed' });
  const identifier = record(record(result).value)[key];
  if (typeof identifier !== 'string') {
    throw new Error('Expected confirmed durable identifier ' + key);
  }
  return identifier;
}

async function authorize(
  repo: ScreeningRepository,
  lease: ScreeningLease,
  subject: Work,
  ordinal: number,
) {
  const payload = reservation(lease, subject);
  const attemptId = confirmedKey(
    await call(repo, 'claimAndReserve', {
      ...payload,
      operationId: 'reserve-' + String(ordinal),
    }),
    'attemptId',
  );
  const { scopeId, ledgerGeneration, meterBinding, charge, ...binding } =
    payload;
  const attempt = { ...binding, attemptId, expectedCharge: charge };
  expect(
    await call(repo, 'markDispatchAuthorized', {
      ...attempt,
      operationId: 'authorize-' + String(ordinal),
    }),
  ).toMatchObject({
    kind: 'confirmed',
    value: { attemptId, transition: 'authorized' },
  });
  expect(
    await call(repo, 'confirmDispatch', {
      ...attempt,
      scopeId,
      ledgerGeneration,
      meterBinding,
    }),
  ).toBe(true);
  return { ...binding, attemptId };
}

const usage = {
  requests: 1,
  inputTokens: 871,
  completionTokens: 0,
  combinedTokens: 871,
};
const invalidAnswer = {
  attributable: true,
  expectedId: 'p1',
  rawScore: 3.74609375,
  result: null,
  disposition: 'invalid_response',
};
const acceptedResult = {
  id: 'p1',
  rawScore: 3.74609375,
  priority: 74.921875,
  technical: 'direct',
  eligibility: 'uncertain',
  reason: 'experience_gap',
  excerpt: { choice: 'sentence_2', span: [1, 49, 80] },
};
function receipt(id: string, metering: unknown) {
  return {
    delivery: 'responded',
    observedStart: true,
    completion: 'evidenced',
    envelope: 'attributable',
    disposition: 'completed',
    status: 200,
    terminal: 'verified',
    receiptDigest: sha('synthetic reply ' + id),
    metering,
  };
}
const reliable = {
  kind: 'reliable',
  exact: usage,
  lowerBound: {},
  unrepresentable: [],
};

it('charges Gemini attempts against verified scope and usage', async () => {
  const env = await setup();
  const subject = work('quota');
  expect(subject.request).toMatchObject({
    bodyBytes: 8494,
    bodySha256:
      'a976d70f63c798d53beefdef086ea4d4a1ba63757f7defe08fc2a5161773f73c',
  });
  expect(subject.charge).toEqual({
    requests: 1,
    inputTokens: 9256,
    completionTokens: 0,
    combinedTokens: 9256,
  });
  const lease = await env.acquire(1);
  const payload = reservation(lease, subject);
  confirmedKey(
    await register(env.repo, lease, subject, 'register-quota'),
    'workKey',
  );
  for (const [label, patch] of [
    ['foreign-generation', { ledgerGeneration: 'different-generation' }],
    [
      'foreign-project',
      { meterBinding: { ...meterBinding, providerProjectId: 'other-project' } },
    ],
    [
      'cross-route',
      { meterBinding: { ...meterBinding, model: 'openai/gpt-oss-120b' } },
    ],
    [
      'forged-charge',
      {
        charge: { ...subject.charge, inputTokens: 8032, combinedTokens: 8032 },
      },
    ],
    [
      'wrong-witness',
      { request: { ...subject.request, bodySha256: 'f'.repeat(64) } },
    ],
  ] as const) {
    expect(
      await call(env.repo, 'claimAndReserve', {
        ...payload,
        ...patch,
        operationId: label,
      }),
    ).toMatchObject({ kind: 'refused' });
  }
  expect(
    await call(env.open('reset'), 'claimAndReserve', {
      ...payload,
      operationId: 'after-known-loss',
    }),
  ).toMatchObject({ kind: 'refused' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(0);
  expect(await env.balance()).toEqual({
    rpm: 5,
    rpd: 5,
    tpm: 280000,
    'combined-grant': 280000,
  });

  const attempt = await authorize(env.repo, lease, subject, 1);
  expect(await env.balance()).toEqual({
    rpm: 4,
    rpd: 4,
    tpm: 270744,
    'combined-grant': 270744,
  });
  expect(
    await call(env.repo, 'settleAttempt', {
      ...attempt,
      operationId: 'settle-invalid-answer',
      receipt: receipt(attempt.attemptId, reliable),
      observation: invalidAnswer,
    }),
  ).toMatchObject({ kind: 'confirmed' });
  expect(await env.balance()).toEqual({
    rpm: 4,
    rpd: 4,
    tpm: 279129,
    'combined-grant': 279129,
  });
  expect(
    await call(env.repo, 'readCase', {
      schemaVersion,
      identity: subject.identity,
    }),
  ).toMatchObject({ accepted: null });

  for (const scenario of [
    {
      id: 'missing',
      metering: {
        kind: 'absent',
        exact: {},
        lowerBound: {},
        unrepresentable: [],
      },
      debit: 9256,
    },
    {
      id: 'contradictory',
      metering: {
        kind: 'contradictory',
        exact: {},
        lowerBound: { requests: 1, inputTokens: 871 },
        unrepresentable: [],
      },
      debit: 9256,
    },
    {
      id: 'overrun',
      metering: {
        ...reliable,
        exact: { ...usage, inputTokens: 10000, combinedTokens: 10000 },
      },
      debit: 10000,
    },
  ]) {
    env.advance(1_000);
    const next = work(scenario.id);
    expect(
      await register(env.repo, lease, next, 'register-' + scenario.id),
    ).toMatchObject({ kind: 'confirmed' });
    const ordinal =
      ['missing', 'contradictory', 'overrun'].indexOf(scenario.id) + 2;
    const started = await authorize(env.repo, lease, next, ordinal);
    expect(
      await call(env.repo, 'settleAttempt', {
        ...started,
        operationId: 'settle-' + scenario.id,
        receipt: receipt(started.attemptId, scenario.metering),
        observation: invalidAnswer,
      }),
    ).toMatchObject({ kind: 'confirmed' });
    const saved: unknown = (
      await env.db.collection('screeningAttempts').doc(started.attemptId).get()
    ).data();
    expect(saved).toMatchObject({
      state: 'settled',
      metering: {
        effectiveDebit: { requests: 1, inputTokens: scenario.debit },
      },
    });
  }
  env.advance(1_000);
  expect(await env.balance()).toEqual({
    rpm: 1,
    rpd: 1,
    tpm: 250_617,
    'combined-grant': 250_617,
  });
  const extra = work('after-overrun');
  expect(
    await register(env.repo, lease, extra, 'register-extra'),
  ).toMatchObject({ kind: 'confirmed' });
  expect(
    await call(env.repo, 'claimAndReserve', {
      ...reservation(lease, extra),
      operationId: 'closed-after-overrun',
    }),
  ).toMatchObject({ kind: 'refused', reason: 'quota_exhausted' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(4);
});

it('reconstructs the exact request within durable record limits', async () => {
  const indexes: unknown = JSON.parse(
    readFileSync(
      new URL(
        '../../../../infra/local/firestore-emulator/firestore.indexes.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const exemptedFields: unknown = expect.arrayContaining([
    {
      collectionGroup: 'screeningWork',
      fieldPath: 'rankingInputText',
      indexes: [],
    },
  ]);
  expect(indexes).toMatchObject({ fieldOverrides: exemptedFields });
  const base =
    renderedProfile + '\n' + 'Practice "Łódź" event tracking. '.repeat(900);
  const encoded = (profile: string) =>
    JSON.stringify({ ...oracleInput, profile });
  const contribution = (text: string) =>
    bytes({ marker: 0, rankingInputText: text }) - bytes({ marker: 0 });
  const padding = 40_960 - contribution(encoded(base));
  expect(padding).toBeGreaterThan(0);
  const input = encoded(base + 'a'.repeat(padding));
  const tooLarge = encoded(base + 'a'.repeat(padding + 1));
  expect(contribution(tooLarge)).toBe(40_961);

  const env = await setup();
  const subject = work('terminal-headroom', input);
  expect(subject.request.bodyBytes).toBeLessThan(64 * 1024);
  let lease = await env.acquire(1);
  const workKey = confirmedKey(
    await register(env.repo, lease, subject, 'register-boundary'),
    'workKey',
  );
  expect(
    await register(
      env.repo,
      lease,
      work('one-over', tooLarge),
      'register-too-large',
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await register(
      env.repo,
      lease,
      {
        ...subject,
        spanMap: [
          [1, 0, 47],
          [1, 49, 80],
        ],
      },
      'replace-exact-spans',
    ),
  ).toMatchObject({ kind: 'refused' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(0);

  for (const ordinal of [1, 2, 3, 4]) {
    if (ordinal > 1) {
      expect(
        await env.repo.close({
          lease,
          operationId: 'close-' + String(ordinal),
        }),
      ).toMatchObject({ kind: 'confirmed' });
      env.advance(60_001);
      lease = await env.acquire(ordinal);
    }
    const attempt = await authorize(env.repo, lease, subject, ordinal);
    const final = ordinal === 4;
    expect(
      await call(env.repo, 'settleAttempt', {
        ...attempt,
        operationId: 'settle-' + String(ordinal),
        receipt: final
          ? receipt(attempt.attemptId, reliable)
          : {
              ...receipt(attempt.attemptId, {
                kind: 'absent',
                exact: {},
                lowerBound: {},
                unrepresentable: [],
              }),
              completion: 'unproven',
              disposition: 'transport_failure',
              status: 503,
              terminal: 'unproven',
            },
        observation: final
          ? { ...invalidAnswer, disposition: 'valid', result: acceptedResult }
          : null,
        publicationAllowed: () => final,
      }),
    ).toMatchObject({
      kind: 'confirmed',
      value: { transition: 'settled', attemptId: attempt.attemptId },
    });
  }
  const ref = env.db.collection('screeningWork').doc(workKey);
  const row = record((await ref.get()).data());
  const { rankingInputText, ...metadata } = row;
  expect(rankingInputText).toBe(input);
  expect(row.participations).toHaveLength(4);
  expect(bytes(row) - bytes(metadata)).toBe(40_960);
  expect(bytes(metadata)).toBeLessThanOrEqual(10_240);
  expect(bytes(row)).toBeLessThanOrEqual(51_200);
  expect(JSON.stringify(metadata)).not.toContain('Łódź');
  const lookup = { schemaVersion, identity: subject.identity };
  const readback = record(await call(env.open(), 'readCase', lookup));
  expect(readback).toMatchObject({
    rankingInputText,
    spanMap,
    accepted: { priority: 74.921875 },
  });
  if (
    typeof readback.rankingInputText !== 'string' ||
    !Array.isArray(readback.spanMap)
  ) {
    throw new Error(
      'Expected reconstructable input and spans from repository readback',
    );
  }
  const rebuilt = post(readback.rankingInputText, readback.spanMap);
  expect(Buffer.byteLength(rebuilt)).toBe(subject.request.bodyBytes);
  expect(sha(rebuilt)).toBe(subject.request.bodySha256);
  const attempts = await env.db.collection('screeningAttempts').get();
  expect(attempts.size).toBe(4);
  for (const attempt of attempts.docs) {
    const saved = attempt.data();
    expect(saved).toMatchObject({
      schemaVersion,
      state: 'settled',
      request: subject.request,
    });
    expect(bytes(saved)).toBeLessThanOrEqual(4096);
    expect(JSON.stringify(saved)).not.toMatch(
      /Łódź|probabilities|SQL is preferred/u,
    );
  }
  const proofs = await env.db.collection('screeningOperations').get();
  expect(proofs.size).toBeGreaterThanOrEqual(13);
  for (const proof of proofs.docs) {
    expect(bytes(proof.data())).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(proof.data())).not.toMatch(
      /Łódź|probabilities|SQL is preferred/u,
    );
  }
  await ref.update({
    rankingInputText: input.replace('Build APIs', 'Write APIs'),
  });
  expect(await call(env.open(), 'readCase', lookup)).toBeNull();
  await ref.update({ rankingInputText: FieldValue.delete() });
  expect(await call(env.open(), 'readCase', lookup)).toBeNull();
}, 90_000);
