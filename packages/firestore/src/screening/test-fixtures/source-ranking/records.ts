import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  candidateProfileSchema,
  canonicalIngestionJson,
  hashIngestionJson,
  prepareRankingInputV1,
  rankingAnalysisIdentitySchema,
  rankingPins,
  rankingReceiptSchema,
  rankingRequestSchema,
  rankingVersion,
  sourceIdentitySchema,
  type VacancyObservation,
} from '@job-scout/core';
import { exactFields } from '../../../ingestion/documents.ts';
import type {
  SourceRankingAuthority,
  SourceRankingAuthorityStore,
} from '../../source-ranking.ts';

const example = requireRecord(
  JSON.parse(
    readFileSync(
      new URL(
        '../../../../../core/src/test-fixtures/ranking/example.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ),
);
const oracle = requireRecord(example.oracle);
const profile = candidateProfileSchema.parse(example.profile);

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object in the ranking fixture');
  }
  return Object.fromEntries(Object.entries(value));
}

export const datasetId = 'c65a771b-86a5-43d1-b501-5cc8e03eb19d';
export const charge = {
  requests: 1,
  inputTokens: 7_000,
  completionTokens: 1_200,
  combinedTokens: 8_200,
};
export const usage = {
  requests: 1,
  inputTokens: 442,
  completionTokens: 78,
  combinedTokens: 520,
};
export const commandLimit = {
  requests: 4,
  inputTokens: 28_000,
  completionTokens: 4_800,
  combinedTokens: 32_800,
};
export const maintenanceBudget = { reads: 100, writes: 30, deletes: 40 };
export const result = {
  id: 'p1',
  score: 82,
  reason: 'The vacancy calls for reliable platform systems.',
} as const;

function decodeAuthority(value: unknown): SourceRankingAuthority {
  const { member, state, providerCheckedAt, receivedAt } = exactFields(value, [
    'member',
    'state',
    'providerCheckedAt',
    'receivedAt',
  ]);
  const { identity, revision, contentHash, provenance, policyRevision } =
    exactFields(member, [
      'identity',
      'revision',
      'contentHash',
      'provenance',
      'policyRevision',
    ]);
  if (
    (state !== 'active' && state !== 'unavailable' && state !== 'pending') ||
    typeof providerCheckedAt !== 'string' ||
    typeof receivedAt !== 'string' ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof contentHash !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(contentHash) ||
    typeof provenance !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(provenance) ||
    typeof policyRevision !== 'string' ||
    !policyRevision
  ) {
    throw new Error('Invalid synthetic source authority');
  }
  return {
    member: {
      identity: sourceIdentitySchema.parse(identity),
      revision,
      contentHash,
      provenance,
      policyRevision,
    },
    state,
    providerCheckedAt,
    receivedAt,
  };
}

export const authorityStore: SourceRankingAuthorityStore = {
  reference: (db, identity) =>
    db.collection('sourceRankingFixtureAuthority').doc(identity.recordId),
  decode: decodeAuthority,
};

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function materializeOracle(
  template: Readonly<Record<string, unknown>>,
  input: string,
): unknown {
  return JSON.parse(
    JSON.stringify(template),
    (_key: string, value: unknown): unknown => {
      if (value === '<instruction>') {
        return oracle.instruction;
      }
      if (value === '<user-message>') {
        return input;
      }
      return value;
    },
  );
}

export function project(observation: VacancyObservation, revision: number) {
  const projection = prepareRankingInputV1(profile, {
    datasetId,
    campaignId: 'source-fixture-jobicy',
    caseId: observation.identity.recordId,
    observation,
    revision,
  });
  if (projection.kind !== 'ok') {
    throw new Error('Expected the projected Jobicy observation');
  }
  const { identity: provenance, rankingInputText } = projection.value;
  const capture = canonicalIngestionJson(
    materializeOracle(requireRecord(oracle.capture), rankingInputText),
  );
  const body = JSON.stringify(
    materializeOracle(requireRecord(oracle.post), rankingInputText),
  );
  const captureSha256 = digest(capture);
  const bodySha256 = digest(body);
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  const descriptorSha256 = hashIngestionJson([
    rankingPins.wire,
    'POST',
    'https://api.groq.com',
    '/openai/v1/chat/completions',
    {
      host: 'api.groq.com',
      accept: 'application/json',
      'accept-encoding': 'identity',
      'content-type': 'application/json',
      'content-length': String(bodyBytes),
      connection: 'close',
    },
    captureSha256,
    bodySha256,
  ]);
  const request = rankingRequestSchema.parse({
    captureSha256,
    captureBytes: Buffer.byteLength(capture, 'utf8'),
    bodySha256,
    bodyBytes,
    descriptorSha256,
  });
  const identity = rankingAnalysisIdentitySchema.parse({
    ...provenance,
    instructionVersion: rankingPins.instruction,
    instructionSha256: rankingPins.instructionSha256,
    wireVersion: rankingPins.wire,
    serializerVersion: rankingPins.serializer,
    verifierVersion: rankingPins.verifier,
    compatibilityVersion: rankingPins.compatibility,
    descriptorSha256,
  });
  return {
    schemaVersion: rankingVersion,
    identity,
    rankingInputText,
    request,
  } as const;
}

export function responded(physicalResponseId: string) {
  // The persistence seam consumes trusted singleton completion evidence. The
  // Worker integration exercises the real ADK lifecycle that produces it.
  const responseBody = JSON.stringify({
    id: 'source-fixture-' + physicalResponseId,
    object: 'chat.completion',
    model: 'openai/gpt-oss-120b',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify(result) },
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.combinedTokens,
    },
  });
  return rankingReceiptSchema.parse({
    delivery: 'responded',
    observedStart: true,
    completion: 'evidenced',
    envelope: 'attributable',
    disposition: 'completed',
    terminal: 'verified',
    status: 200,
    receiptDigest: digest(responseBody),
    metering: {
      kind: 'reliable',
      exact: usage,
      lowerBound: {},
      unrepresentable: [],
    },
  });
}
