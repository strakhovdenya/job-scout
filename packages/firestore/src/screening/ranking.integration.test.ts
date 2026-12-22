import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { FieldValue } from '@google-cloud/firestore';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  type RankingAnalysisIdentityV1,
  type RankingObservationV1,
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
  type ScreeningMutation,
  type ScreeningRepository,
} from '../index.ts';
import { withFixtureTarget } from '../ingestion/test-fixtures/fixture-target.ts';
import { transactionFaults } from '../ingestion/test-fixtures/transaction-io.ts';

const schemaVersion = 'ranking-v1';
const datasetId = 'c65a771b-86a5-43d1-b501-5cc8e03eb19d';
const scopeId = 'ranking-synthetic-scope';
const ledgerGeneration = 'ranking-synthetic-ledger';
const utc = Date.parse('2026-04-04T12:00:00.000Z');
const charge = {
  requests: 1,
  inputTokens: 7_000,
  completionTokens: 1_200,
  combinedTokens: 8_200,
};
const usage = {
  requests: 1,
  inputTokens: 442,
  completionTokens: 78,
  combinedTokens: 520,
};
const commandLimit = {
  requests: 4,
  inputTokens: 28_000,
  completionTokens: 4_800,
  combinedTokens: 32_800,
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error('Expected a synthetic JSON object');
  }
  return value;
}

const fixture = record(
  JSON.parse(
    readFileSync(
      new URL(
        '../../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ),
);
const oracle = record(fixture.oracle);
const profileIdentity = confirmedProfile();

function confirmedProfile() {
  const profile = candidateProfileSchema.parse(fixture.profile);
  const result = getCandidateProfileIdentity({
    ...profile,
    profileRevision: 'x'.repeat(64),
  });
  if (result.kind !== 'ok') {
    throw new Error('Expected a valid synthetic maximum profile revision');
  }
  return result.value;
}

function sha(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function bytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function maximumId(prefix: string) {
  return prefix.padEnd(128, 'x');
}

function oracleRequest(rankingInputText: string) {
  function encode(template: Record<string, unknown>) {
    return JSON.stringify(
      JSON.parse(
        JSON.stringify(template),
        (_key: string, value: unknown): unknown => {
          if (value === '<instruction>') {
            return oracle.instruction;
          }
          if (value === '<user-message>') {
            return rankingInputText;
          }
          return value;
        },
      ),
    );
  }
  const capture = encode(record(oracle.capture));
  const body = encode(record(oracle.post));
  return {
    captureSha256: sha(capture),
    captureBytes: Buffer.byteLength(capture),
    bodySha256: sha(body),
    bodyBytes: Buffer.byteLength(body),
    descriptorSha256: sha('synthetic ranking descriptor ' + sha(body)),
  };
}

function work(
  rankingInputText = JSON.stringify(oracle.user),
  caseId = maximumId('rank-case'),
) {
  const request = oracleRequest(rankingInputText);
  const identity: RankingAnalysisIdentityV1 = {
    datasetId,
    campaignId: maximumId('rank-campaign'),
    caseId,
    revision: Number.MAX_SAFE_INTEGER,
    provenance: sha('synthetic exact generating provenance'),
    profile: profileIdentity,
    projectionVersion: 'ranking-profile-text-v1',
    inputSha256: sha(rankingInputText),
    instructionVersion: 'early-m3-ranking-v1',
    instructionSha256:
      '30d9b64a9af199ee4faf6f7a07409fe947d14e8de5e1807439f3c15d01faec80',
    wireVersion: 'ranking-singleton-wire-v1',
    serializerVersion: 'ranking-groq-json-v1',
    verifierVersion: 'ranking-response-verifier-v1',
    compatibilityVersion: 'ranking-exact-compatibility-v1',
    descriptorSha256: request.descriptorSha256,
  };
  return { schemaVersion, identity, rankingInputText, request };
}

function nearStorageLimit() {
  const { profile, profileRefs, vacancies } = record(oracle.user);
  const first: unknown = Array.isArray(vacancies) ? vacancies[0] : undefined;
  const original = record(first);
  const priorSegments: unknown[] = Array.isArray(original.segments)
    ? original.segments
    : [];
  const paragraphs = Array.from({ length: 28 }, (_, index) => ({
    field: 'description',
    segmentId: 'd-' + String(index + 2),
    text: 'Process "events" from Łódź in every example. '.repeat(23).trim(),
  }));
  const segments = [...priorSegments, ...paragraphs];
  const last = paragraphs.at(-1);
  if (!last) {
    throw new Error('Expected the final size fixture paragraph');
  }
  const user = { profile, profileRefs, vacancies: [{ ...original, segments }] };
  const contribution = (text: string) =>
    bytes({ marker: 0, rankingInputText: text }) - bytes({ marker: 0 });
  const padding = 40_960 - contribution(JSON.stringify(user));
  expect(padding).toBeGreaterThan(0);
  last.text += ' ' + 'x'.repeat(padding - 1);
  const text = JSON.stringify(user);
  expect(contribution(text)).toBe(40_960);
  last.text += 'x';
  return { maximum: text, oneByteOver: JSON.stringify(user) };
}

function confirmed<T>(result: ScreeningMutation<T>): T {
  expect(result.kind).toBe('confirmed');
  if (result.kind !== 'confirmed') {
    throw new Error('Expected confirmed historic repository operation');
  }
  return result.value;
}

function ranking(
  repo: ScreeningRepository,
  method: keyof ScreeningRepository,
  payload: unknown,
): Promise<unknown> {
  // The baseline repository types do not yet expose the ranking overloads.
  const operation: unknown = Reflect.get(repo, method);
  if (typeof operation !== 'function') {
    throw new Error('Expected the public repository operation');
  }
  const result: unknown = Reflect.apply(operation, repo, [payload]);
  return Promise.resolve(result);
}

function confirmedKey(result: unknown, key: 'workKey' | 'attemptId') {
  expect(result).toMatchObject({ kind: 'confirmed' });
  const id = record(record(result).value)[key];
  if (typeof id !== 'string') {
    throw new Error('Ranking operation must return its durable identifier');
  }
  return id;
}

function opening(
  requests: number,
  providerRequests: number,
): ScreeningAllowance {
  const meters = [
    {
      id: maximumId('parent-requests'),
      unit: 'requests',
      remaining: providerRequests,
    },
    {
      id: maximumId('model-input'),
      unit: 'inputTokens',
      remaining: commandLimit.inputTokens,
    },
    {
      id: maximumId('model-generation'),
      unit: 'completionTokens',
      remaining: commandLimit.completionTokens,
    },
    {
      id: maximumId('parent-combined'),
      unit: 'combinedTokens',
      remaining: commandLimit.combinedTokens,
    },
  ] as const;
  return {
    scopeId,
    generation: ledgerGeneration,
    nextEligibleAtMs: utc,
    meters: [
      ...meters.map((meter) => ({
        ...meter,
        startsAtMs: utc - 1,
        endsAtMs: utc + 900_000,
      })),
      {
        id: maximumId('finite-requests'),
        unit: 'requests',
        remaining: requests,
        localAuthorizationCeiling: requests,
        localAuthorizationId: maximumId('finite-grant'),
        startsAtMs: utc - 1,
        endsAtMs: utc + 900_000,
      },
      {
        id: maximumId('finite-tokens'),
        unit: 'combinedTokens',
        remaining: commandLimit.combinedTokens,
        localAuthorizationCeiling: commandLimit.combinedTokens,
        localAuthorizationId: maximumId('finite-grant'),
        startsAtMs: utc - 1,
        endsAtMs: utc + 900_000,
      },
    ],
  };
}

async function setup(requests = 4, providerRequests = requests) {
  const config = withFixtureTarget(process.env, (verified) => verified);
  await probeEmulator(assertLocalEmulatorTarget(config));
  await resetEmulatorDatabase(config);
  const db = createFirestore(config);
  onTestFinished(() => db.terminate());
  const faults = transactionFaults(db);
  let now = 0;
  const store = {
    processId: 'test-fixture-ranking',
    volumeId: 'test-fixture-ranking',
    hubUrl: 'http://127.0.0.1:4400',
  };
  function open(continuity: 'current' | 'reset' = 'current') {
    const repository = createScreeningRepository(
      {
        config,
        datasetId,
        role: 'fixtures',
        store: { ...store, continuity },
      },
      {
        now: () => now,
        utcNow: () => utc + now,
        signal: new AbortController().signal,
        io: faults.seam,
      },
    );
    onTestFinished(() => repository.dispose());
    return repository;
  }
  const repo = open();
  confirmed(
    await repo.recoverAllowance({
      operationId: 'rank-enroll',
      allowance: opening(requests, providerRequests),
      verify: () => Promise.resolve(true),
    }),
  );
  async function acquire(index: number, repository = repo) {
    return confirmed(
      await repository.acquire({
        operationId: maximumId('acquire-' + String(index)),
        logicalCommandId: maximumId('command-' + String(index)),
        ownerToken: maximumId('owner-' + String(index)),
        commandLimit,
      }),
    );
  }
  return {
    db,
    repo,
    acquire,
    open,
    faults,
    advance(ms: number) {
      now += ms;
    },
  };
}

function register(
  repo: ScreeningRepository,
  lease: ScreeningLease,
  subject: ReturnType<typeof work>,
  operationId: string,
) {
  return ranking(repo, 'registerWork', {
    schemaVersion,
    lease,
    operationId,
    identity: subject.identity,
    rankingInputText: subject.rankingInputText,
  });
}

function reserve(
  repo: ScreeningRepository,
  lease: ScreeningLease,
  subject: ReturnType<typeof work>,
  operationId: string,
  generation = ledgerGeneration,
) {
  return ranking(repo, 'claimAndReserve', {
    schemaVersion,
    lease,
    operationId,
    scopeId,
    ledgerGeneration: generation,
    charge,
    participant: { identity: subject.identity, localId: 'p1' },
    request: subject.request,
  });
}

async function authorize(
  repo: ScreeningRepository,
  lease: ScreeningLease,
  subject: ReturnType<typeof work>,
  ordinal: string,
) {
  const attemptId = confirmedKey(
    await reserve(repo, lease, subject, maximumId('reserve-' + ordinal)),
    'attemptId',
  );
  const attempt = {
    schemaVersion,
    attemptId,
    lease,
    participant: { identity: subject.identity, localId: 'p1' },
    request: subject.request,
  };
  expect(
    await ranking(repo, 'markDispatchAuthorized', {
      ...attempt,
      operationId: maximumId('authorize-' + ordinal),
      expectedCharge: charge,
    }),
  ).toMatchObject({
    kind: 'confirmed',
    value: { transition: 'authorized', attemptId },
  });
  expect(
    await ranking(repo, 'confirmDispatch', {
      ...attempt,
      scopeId,
      ledgerGeneration,
      expectedCharge: charge,
    }),
  ).toBe(true);
  return attempt;
}

function observation(reason: string, accept: boolean): RankingObservationV1 {
  return {
    expectedId: 'p1',
    attributable: true,
    rawScore: 82,
    result: accept ? { id: 'p1', score: 82, reason } : null,
    disposition: accept ? 'valid' : 'invalid_response',
  };
}

function receipt(attemptId: string, exact = true) {
  return {
    delivery: exact ? 'responded' : 'possible',
    observedStart: exact,
    completion: exact ? 'evidenced' : 'unproven',
    envelope: exact ? 'attributable' : null,
    disposition: exact ? 'completed' : 'transport_failure',
    receiptDigest: sha('synthetic physical receipt ' + attemptId),
    metering: exact
      ? { kind: 'reliable', exact: usage, lowerBound: {}, unrepresentable: [] }
      : {
          kind: 'contradictory',
          exact: {},
          lowerBound: { requests: 1, inputTokens: 8_001 },
          unrepresentable: [],
        },
  };
}

function remaining(
  allowance: ScreeningAllowance | null,
  kind: 'provider' | 'grant' = 'provider',
) {
  return Object.fromEntries(
    allowance?.meters
      .filter(({ localAuthorizationId }) =>
        kind === 'provider'
          ? localAuthorizationId === undefined
          : localAuthorizationId !== undefined,
      )
      .map(({ unit, remaining }) => [unit, remaining]) ?? [],
  );
}

it('preserves and reconstructs one bounded immutable input at terminal size limits', async () => {
  const { maximum, oneByteOver } = nearStorageLimit();
  expect(
    bytes({ marker: 0, rankingInputText: oneByteOver }) - bytes({ marker: 0 }),
  ).toBe(40_961);
  const env = await setup();
  const subject = work(maximum);
  let lease = await env.acquire(1);
  const workKey = confirmedKey(
    await register(env.repo, lease, subject, maximumId('register-work')),
    'workKey',
  );
  expect(
    await register(
      env.repo,
      lease,
      work(oneByteOver, 'one-byte-over'),
      'register-over-limit',
    ),
  ).toMatchObject({ kind: 'refused' });
  expect(
    await register(
      env.repo,
      lease,
      { ...subject, rankingInputText: oneByteOver },
      'replace-exact-input',
    ),
  ).toMatchObject({ kind: 'refused' });
  const history = [];
  for (const ordinal of [1, 2, 3, 4]) {
    if (ordinal > 1) {
      confirmed(
        await env.repo.close({
          lease,
          operationId: maximumId('close-' + String(ordinal)),
        }),
      );
      env.advance(60_001);
      lease = await env.acquire(ordinal);
    }
    const attempt = await authorize(env.repo, lease, subject, String(ordinal));
    const final = ordinal === 4;
    const reason = String(ordinal) + '"é'.repeat(170) + 'a';
    const score = 78 + ordinal;
    expect(Buffer.byteLength(reason)).toBe(512);
    // The reply arrived, but local terminal confirmation timed out on the
    // first three attempts. A later command can resume after the cooldown.
    const physicalReceipt = {
      ...receipt(attempt.attemptId),
      status: 200,
      finishReason: 'stop',
      disposition: final ? 'completed' : 'cleanup_failed',
      terminal: final ? 'verified' : 'unproven',
    } as const;
    const retainedObservation = {
      expectedId: 'p1',
      attributable: true,
      rawScore: score,
      disposition: 'valid',
      reason,
    } as const;
    expect(
      await ranking(env.repo, 'settleAttempt', {
        ...attempt,
        operationId: maximumId('settle-' + String(ordinal)),
        receipt: physicalReceipt,
        observation: {
          ...retainedObservation,
          result: final ? { id: 'p1', score, reason } : null,
        },
        publicationAllowed: () => true,
      }),
    ).toMatchObject({
      kind: 'confirmed',
      value: { transition: 'settled', attemptId: attempt.attemptId },
    });
    if (!final) {
      expect(
        await ranking(env.repo, 'readCase', {
          schemaVersion,
          identity: subject.identity,
        }),
      ).toMatchObject({ accepted: null });
    }
    history.push({
      receipt: physicalReceipt,
      participation: {
        ordinal,
        attemptId: attempt.attemptId,
        logicalCommandId: lease.logicalCommandId,
        localId: 'p1',
        disposition: final ? 'accepted' : 'unresolved',
        observation: retainedObservation,
      },
    });
  }
  const participations = history.map(({ participation }) => participation);
  const terminal = participations.at(-1);
  if (!terminal) {
    throw new Error('Expected the accepted terminal participation');
  }
  const accepted = { attemptId: terminal.attemptId, score: 82 };
  const rowRef = env.db.collection('screeningWork').doc(workKey);
  const safeRow = record((await rowRef.get()).data());
  expect(safeRow).toMatchObject({
    schemaVersion,
    rankingInputText: maximum,
    accepted,
    participations,
  });
  const serializedRow = JSON.stringify(safeRow);
  for (const { participation } of history) {
    expect(
      serializedRow.split(JSON.stringify(participation.observation.reason)),
    ).toHaveLength(2);
  }
  const { rankingInputText, ...metadata } = safeRow;
  if (typeof rankingInputText !== 'string') {
    throw new Error('Expected the immutable ranking message');
  }
  expect(bytes(safeRow) - bytes(metadata)).toBe(40_960);
  expect(bytes(metadata)).toBeLessThanOrEqual(10_240);
  expect(bytes(safeRow)).toBeLessThanOrEqual(51_200);
  const reconstructed = oracleRequest(rankingInputText);
  const attempts = await env.db.collection('screeningAttempts').get();
  expect(attempts.size).toBe(4);
  for (const { participation, receipt: retainedReceipt } of history) {
    const attempt = attempts.docs
      .find(({ id }) => id === participation.attemptId)
      ?.data();
    expect(attempt).toMatchObject({
      schemaVersion,
      state: 'settled',
      request: reconstructed,
      receipt: retainedReceipt,
    });
    expect(bytes(attempt)).toBeLessThanOrEqual(4_096);
    expect(JSON.stringify(attempt)).not.toContain('Łódź in every example');
  }
  const proofs = await env.db.collection('screeningOperations').get();
  expect(proofs.size).toBeGreaterThanOrEqual(13);
  for (const proof of proofs.docs) {
    expect(bytes(proof.data())).toBeLessThanOrEqual(1_024);
    expect(JSON.stringify(proof.data())).not.toContain('Łódź in every example');
  }
  expect(
    await ranking(env.open(), 'readCase', {
      schemaVersion,
      identity: subject.identity,
    }),
  ).toMatchObject({
    rankingInputText: maximum,
    accepted,
    participations,
  });
  await rowRef.update({ rankingInputText: FieldValue.delete() });
  expect(
    await ranking(env.open(), 'readCase', {
      schemaVersion,
      identity: subject.identity,
    }),
  ).toBeNull();
}, 90_000);

it('reserves confirms and settles one attempted charge without unsupported credit', async () => {
  const env = await setup(1, 2);
  const lease = await env.acquire(1);
  const subject = work();
  expect(
    await register(env.repo, lease, subject, 'register-exact'),
  ).toMatchObject({ kind: 'confirmed' });
  expect(
    await reserve(env.repo, lease, subject, 'wrong-generation', 'unverified'),
  ).toMatchObject({ kind: 'refused' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(0);

  const attempt = await authorize(env.repo, lease, subject, 'one');
  const foreignIdentity = work(
    subject.rankingInputText,
    'same-local-id-foreign-case',
  );
  expect(
    await ranking(env.repo, 'confirmDispatch', {
      ...attempt,
      scopeId,
      ledgerGeneration,
      expectedCharge: charge,
      participant: { identity: foreignIdentity.identity, localId: 'p1' },
    }),
  ).toBe(false);
  const reserved = await env.repo.readAllowance(scopeId);
  expect(remaining(reserved)).toEqual({
    requests: 1,
    inputTokens: 21_000,
    completionTokens: 3_600,
    combinedTokens: 24_600,
  });
  expect(remaining(reserved, 'grant')).toEqual({
    requests: 0,
    combinedTokens: 24_600,
  });
  const settlement = {
    ...attempt,
    operationId: 'settle-exact',
    receipt: { ...receipt(attempt.attemptId), terminal: 'verified' },
    observation: observation('Backend work is relevant.', true),
    publicationAllowed: () => true,
  };
  env.faults.enable('lose_ack');
  expect(await ranking(env.repo, 'settleAttempt', settlement)).toMatchObject({
    kind: 'confirmed',
  });
  expect(env.faults.readPaths).toEqual(
    expect.arrayContaining([expect.stringMatching(/^screeningOperations\//u)]),
  );
  expect(await ranking(env.repo, 'settleAttempt', settlement)).toMatchObject({
    kind: 'confirmed',
  });
  const settled = await env.repo.readAllowance(scopeId);
  expect(remaining(settled)).toEqual({
    requests: 1,
    inputTokens: 27_558,
    completionTokens: 4_722,
    combinedTokens: 32_280,
  });
  expect(remaining(settled, 'grant')).toEqual({
    requests: 0,
    combinedTokens: 32_280,
  });
  expect(
    await ranking(env.repo, 'readCase', {
      schemaVersion,
      identity: subject.identity,
    }),
  ).toMatchObject({
    accepted: { score: 82 },
  });
  for (const change of [
    {
      profile: {
        ...subject.identity.profile,
        sha256: sha('different full profile'),
      },
    },
    { revision: subject.identity.revision - 1 },
    { provenance: sha('different generating provenance') },
    { inputSha256: sha('different effective input') },
    { instructionSha256: sha('different instruction') },
    { descriptorSha256: sha('different route or settings') },
    { verifierVersion: 'foreign-verifier' },
    { compatibilityVersion: 'foreign-compatibility-policy' },
  ]) {
    const lookup = await ranking(env.repo, 'readCase', {
      schemaVersion,
      identity: { ...subject.identity, ...change },
    });
    expect(isRecord(lookup) ? (lookup.accepted ?? null) : null).toBeNull();
  }
  const other = work(subject.rankingInputText, 'case-no-more-requests');
  expect(
    await register(env.repo, lease, other, 'register-exhausted'),
  ).toMatchObject({ kind: 'confirmed' });
  expect(
    await reserve(env.repo, lease, other, 'must-not-reserve'),
  ).toMatchObject({ kind: 'refused' });
  expect((await env.db.collection('screeningAttempts').get()).size).toBe(1);
  confirmed(
    await env.repo.close({ lease, operationId: 'close-exact-ranking' }),
  );
  const command: unknown = (
    await env.db.collection('screeningCommands').get()
  ).docs[0]?.data();
  const storage = record(record(command).storage);
  expect(storage.reads).toBeLessThanOrEqual(120_000 - 128);
  expect(storage.writes).toBeLessThanOrEqual(30_000 - 16);
  expect(storage.finalReads).toBeLessThanOrEqual(128);
  expect(storage.finalWrites).toBeLessThanOrEqual(16);
}, 60_000);

it('recovers exact acknowledgements and fences stale publication while retaining liability', async () => {
  const env = await setup();
  const lease = await env.acquire(1);
  const subject = work();
  env.faults.enable('lose_ack');
  expect(
    await register(env.repo, lease, subject, 'exact-lost-ack'),
  ).toMatchObject({ kind: 'confirmed' });
  expect(env.faults.readPaths).toEqual(
    expect.arrayContaining([expect.stringMatching(/^screeningOperations\//u)]),
  );
  const changedText = subject.rankingInputText.replace(
    'integration engineer',
    'systems engineer',
  );
  expect(
    await register(env.repo, lease, work(changedText), 'exact-lost-ack'),
  ).toMatchObject({ kind: 'refused' });
  const attempt = await authorize(env.repo, lease, subject, 'lost-reply');
  const commands = await env.db.collection('screeningCommands').get();
  expect(commands.size).toBe(1);
  const command: unknown = commands.docs[0]?.data();
  expect(command).toMatchObject({ storage: null });
  expect(lease.commandDeadlineMs).toBe(2_400_000);
  expect(lease.expiresAtMs).toBe(2_460_000);
  const settlement = {
    ...attempt,
    operationId: 'lost-reply-settlement',
    receipt: receipt(attempt.attemptId, false),
    observation: observation('A syntactically valid but stale result.', true),
    publicationAllowed: () => false,
  };
  env.faults.enable('lose_ack');
  env.faults.makeReadbackUnavailable();
  expect(await ranking(env.repo, 'settleAttempt', settlement)).toMatchObject({
    kind: 'uncertain',
  });
  const resumed = env.open();
  expect(
    await ranking(resumed, 'readCase', {
      schemaVersion,
      identity: subject.identity,
    }),
  ).toMatchObject({ accepted: null });
  const state = remaining(await resumed.readAllowance(scopeId));
  expect(state.requests ?? 0).toBeLessThanOrEqual(3);
  expect(state.inputTokens ?? 0).toBeLessThanOrEqual(19_999);
  expect(state.completionTokens ?? 0).toBeLessThanOrEqual(3_600);
  expect(await env.open('reset').readAllowance(scopeId)).toBeNull();
}, 60_000);

it('declares a single-field index exemption for the immutable ranking input', () => {
  const indexes = new URL(
    '../../../../infra/local/firestore-emulator/firestore.indexes.json',
    import.meta.url,
  );
  expect(existsSync(indexes)).toBe(true);
  const config: unknown = JSON.parse(readFileSync(indexes, 'utf8'));
  expect(config).toEqual({
    indexes: [],
    fieldOverrides: [
      {
        collectionGroup: 'screeningWork',
        fieldPath: 'rankingInputText',
        indexes: [],
      },
    ],
  });
});
