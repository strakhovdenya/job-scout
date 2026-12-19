import {
  rankingDecisionsRawScoreSchema,
  rankingDecisionsResultSchema,
  rankingDecisionsSha256,
  type RankingDecisionsResult,
  type RankingDecisionsSpanMap,
  type ScreeningMeterEvidenceV3,
  type ScreeningMeterUnit,
  type ScreeningPhysicalReceiptV3,
} from '@job-scout/core';
import { z } from 'zod';
import { readDecisionsJson } from './ranking-decisions-json.ts';

const tolerance = 1e-5;
const object = z.record(z.string(), z.unknown());
const probability = z.number().min(0).max(1);
const distribution = z.record(z.string(), probability);
const scoreAnswer = z.strictObject({
  type: z.literal('score'),
  score: rankingDecisionsRawScoreSchema,
  confidence: probability,
  legend: z.record(z.string(), z.string()),
  probabilities: distribution,
});
const choiceAnswer = z.strictObject({
  type: z.literal('choice'),
  choice: z.string(),
  confidence: probability,
  probabilities: distribution,
});
const questionSchema = z.object({
  criteria: z.union([z.array(z.string()), z.record(z.string(), z.string())]),
});
const questionKeys = [
  'p1-priority-b',
  'p1-technical',
  'p1-eligibility',
  'p1-reason',
  'p1-evidence',
] as const;
const questionsSchema = z.strictObject({
  'p1-priority-b': questionSchema,
  'p1-technical': questionSchema,
  'p1-eligibility': questionSchema,
  'p1-reason': questionSchema,
  'p1-evidence': questionSchema,
});

export interface RankingDecisionsObservation {
  readonly expectedId: 'p1';
  readonly attributable: boolean;
  readonly rawScore: number | null;
  readonly disposition: 'valid' | 'invalid_response';
  readonly result: RankingDecisionsResult | null;
}

export type RankingDecisionsReceipt = Omit<
  ScreeningPhysicalReceiptV3,
  'schemaVersion' | 'disposition'
> & {
  disposition: ScreeningPhysicalReceiptV3['disposition'] | 'provider_rejection';
};

const absent: ScreeningMeterEvidenceV3 = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
};
const count = z.int().nonnegative();
const usageSchema = z.object({
  total_input_tokens: count,
  total_output_tokens: count,
  total_tokens: count,
});

function metering(usage: unknown): ScreeningMeterEvidenceV3 {
  if (usage === undefined) {
    return absent;
  }
  const parsed = usageSchema.safeParse(usage);
  if (parsed.success) {
    const {
      total_input_tokens: input,
      total_output_tokens: output,
      total_tokens: total,
    } = parsed.data;
    if (output === 0 && input === total) {
      return {
        ...absent,
        kind: 'reliable',
        exact: {
          requests: 1,
          inputTokens: input,
          completionTokens: 0,
          combinedTokens: input,
        },
      };
    }
  }
  const fields = object.safeParse(usage);
  const input = count.safeParse(fields.data?.total_input_tokens);
  const output = count.safeParse(fields.data?.total_output_tokens);
  const total = count.safeParse(fields.data?.total_tokens);
  const unrepresentable: ScreeningMeterUnit[] = [];
  for (const [unit, value] of [
    ['inputTokens', fields.data?.total_input_tokens],
    ['completionTokens', fields.data?.total_output_tokens],
    ['combinedTokens', fields.data?.total_tokens],
  ] as const) {
    if (
      typeof value === 'number' &&
      value >= 0 &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value)
    ) {
      unrepresentable.push(unit);
    }
  }
  return {
    ...absent,
    kind: 'contradictory',
    unrepresentable,
    lowerBound: {
      requests: 1,
      ...(input.success ? { inputTokens: input.data } : {}),
      ...(output.success ? { completionTokens: output.data } : {}),
      ...(total.success ? { combinedTokens: total.data } : {}),
    },
  };
}

function probabilitiesMatch(
  probabilities: Record<string, number>,
  domain: string[],
) {
  return (
    Object.keys(probabilities).length === domain.length &&
    domain.every((key) => Object.hasOwn(probabilities, key)) &&
    Math.abs(
      Object.values(probabilities).reduce((sum, value) => sum + value, 0) - 1,
    ) <= tolerance
  );
}

function readScore(value: unknown, criteria: unknown): number | null {
  const answer = scoreAnswer.safeParse(value);
  if (!answer.success || !Array.isArray(criteria) || criteria.length !== 6) {
    return null;
  }
  const { legend, probabilities, score } = answer.data;
  const domain = ['0', '1', '2', '3', '4', '5'];
  if (
    Object.keys(legend).length !== domain.length ||
    !domain.every((key, index) => legend[key] === criteria[index]) ||
    !probabilitiesMatch(probabilities, domain)
  ) {
    return null;
  }
  const expectation = domain.reduce(
    (sum, key, index) => sum + index * (probabilities[key] ?? 0),
    0,
  );
  return Math.abs(expectation - score) <= tolerance ? score : null;
}

function readChoice(value: unknown, criteria: unknown): string | null {
  const answer = choiceAnswer.safeParse(value);
  const options = object.safeParse(criteria);
  if (!answer.success || !options.success) {
    return null;
  }
  const { choice, probabilities } = answer.data;
  if (!probabilitiesMatch(probabilities, Object.keys(options.data))) {
    return null;
  }
  const selected = probabilities[choice];
  if (
    selected === undefined ||
    Math.max(...Object.values(probabilities)) - selected > tolerance
  ) {
    return null;
  }
  return choice;
}

function readObservation(
  expected: ExpectedResponse,
  value: unknown,
): RankingDecisionsObservation {
  const invalid = {
    expectedId: 'p1',
    attributable: false,
    rawScore: null,
    disposition: 'invalid_response',
    result: null,
  } as const;
  const questions = questionsSchema.safeParse(expected.questions);
  const answers = object.safeParse(value);
  if (
    !questions.success ||
    !answers.success ||
    Object.keys(answers.data).some((key) => !Object.hasOwn(questions.data, key))
  ) {
    return invalid;
  }
  const [priorityKey, technicalKey, eligibilityKey, reasonKey, evidenceKey] =
    questionKeys;
  const score = readScore(
    answers.data[priorityKey],
    questions.data[priorityKey].criteria,
  );
  if (score === null) {
    return invalid;
  }
  const choice = (
    key: Exclude<(typeof questionKeys)[number], typeof priorityKey>,
  ) => readChoice(answers.data[key], questions.data[key].criteria);
  const excerpt = choice(evidenceKey);
  const span = expected.spanMap[Number(excerpt?.slice('sentence_'.length)) - 1];
  const result = rankingDecisionsResultSchema.safeParse({
    id: 'p1',
    rawScore: score,
    priority: 20 * score,
    technical: choice(technicalKey),
    eligibility: choice(eligibilityKey),
    reason: choice(reasonKey),
    excerpt:
      excerpt === 'insufficient'
        ? { choice: excerpt }
        : { choice: excerpt, span },
  });
  if (!result.success) {
    return { ...invalid, attributable: true, rawScore: score };
  }
  return {
    ...invalid,
    attributable: true,
    rawScore: score,
    disposition: 'valid',
    result: result.data,
  };
}

interface ExpectedResponse {
  readonly attemptId: string;
  readonly bodySha256: string;
  readonly questions: unknown;
  readonly spanMap: RankingDecisionsSpanMap;
}
interface DecisionsReply {
  readonly attemptId: string;
  readonly bodySha256: string;
  readonly status: number;
  readonly body: Buffer | null;
}
const safety = z.enum([
  'safety',
  'prohibited_content',
  'blocklist',
  'content_blocked',
]);

export function decodeRankingDecisionsResponseV1(
  expected: ExpectedResponse,
  reply: DecisionsReply,
) {
  const { status, body } = reply;
  const bound =
    expected.attemptId === reply.attemptId &&
    expected.bodySha256 === reply.bodySha256;
  const value = bound ? readDecisionsJson(body) : null;
  const error = object.safeParse(value?.error);
  const feedback = object.safeParse(value?.prompt_feedback);
  const answers = object.safeParse(value?.answers);
  const blocked =
    (status === 400 &&
      safety.safeParse(error.data?.code).success &&
      value?.answers === undefined) ||
    (status === 200 &&
      value?.error === undefined &&
      answers.success &&
      Object.keys(answers.data).length === 0 &&
      safety.safeParse(feedback.data?.block_reason).success);
  let disposition: RankingDecisionsReceipt['disposition'] = 'transport_failure';
  let observation: RankingDecisionsObservation | null = null;
  if (blocked) {
    disposition = 'refused';
  } else if (status === 200 && bound) {
    disposition = 'completed';
    observation = readObservation(
      expected,
      value?.error === undefined && value?.prompt_feedback === undefined
        ? value?.answers
        : null,
    );
  } else if (status >= 300 && status < 500 && status !== 429) {
    disposition = 'provider_rejection';
  }
  const receipt: RankingDecisionsReceipt = {
    delivery: status > 0 ? 'responded' : 'possible',
    observedStart: status > 0,
    completion: disposition === 'completed' ? 'evidenced' : 'unproven',
    envelope: value ? 'attributable' : null,
    disposition,
    terminal: disposition === 'completed' ? 'verified' : 'unproven',
    metering: metering(value?.usage),
    ...(status > 0 ? { status } : {}),
    ...(body && body.length <= 128 * 1024
      ? { receiptDigest: rankingDecisionsSha256(body) }
      : {}),
  };
  return { receipt, observation };
}
