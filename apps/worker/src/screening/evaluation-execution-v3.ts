import {
  buildScreeningRequestV3,
  runScreeningV3Offline,
  type OfflineScreeningRunV3,
  type ScreeningRequestV3,
} from '@job-scout/agent';
import {
  freezeScreeningData,
  prepareScreeningBasis,
  prepareScreeningContextV3,
  screeningId,
  type CandidateProfileV1,
  type Result,
  type ScreeningContextV3,
} from '@job-scout/core';
import { z } from 'zod';
import {
  catalogProblem,
  evaluationInputsSchema,
  indexRows,
  type EvaluationCase,
  type EvaluationInputsV1,
} from './evaluation-catalog-contracts.ts';
import {
  generationEvidenceSchemaV3,
  participantColumnV3,
} from './evaluation-trace-v3.ts';
import type { EvaluationTime } from './evaluation-result-contracts.ts';
import type {
  EvaluationAttemptV3,
  EvaluationGroupV3,
  EvaluationTraceV3,
} from './evaluation-contracts-v3.ts';

const scriptedProfile = {
  model: 'openai/gpt-oss-20b',
  maxInputTokens: 4096,
  maxCompletionTokens: 2048,
} as const;

const groupsSchema = z
  .array(
    z.strictObject({
      caseIds: z.array(screeningId).min(1).max(2),
      reply: z.discriminatedUnion('kind', [
        generationEvidenceSchemaV3,
        z.strictObject({
          kind: z.literal('status_only'),
          status: z.literal(400),
        }),
        z.strictObject({ kind: z.literal('timeout') }),
        z.strictObject({ kind: z.literal('transport_failure') }),
        z.strictObject({ kind: z.literal('refused') }),
        z.strictObject({ kind: z.literal('no_completion') }),
        z.strictObject({
          kind: z.literal('completion'),
          parts: z.array(z.unknown()),
        }),
      ]),
    }),
  )
  .max(60);

function isEligible(input: EvaluationCase, asOf: string): boolean {
  const expiry = input.vacancy.observation.expiresAt;
  return (
    input.statusEligible &&
    input.dueAt <= asOf &&
    input.eligibleAt <= asOf &&
    (expiry === null || expiry > asOf)
  );
}

function attemptDisposition(
  run: OfflineScreeningRunV3,
): EvaluationAttemptV3['disposition'] {
  if (run.completion === 'evidenced') {
    return 'completed';
  }
  switch (run.disposition) {
    case 'refused':
      return 'refused';
    case 'timeout':
    case 'cancelled':
      return 'timeout';
    case 'responder_failed':
      return 'transport_failure';
    default:
      return 'unproven_completion';
  }
}

async function observeAttempt(
  attemptId: string,
  context: ScreeningContextV3,
  request: ScreeningRequestV3,
  group: EvaluationGroupV3,
  time: EvaluationTime,
): Promise<EvaluationAttemptV3> {
  const { reply } = group;
  let disposition: EvaluationAttemptV3['disposition'];
  let completion: EvaluationAttemptV3['completion'] = 'unproven';
  let decoded: OfflineScreeningRunV3['decoded'] = null;
  switch (reply.kind) {
    case 'evidenced_generation_failure':
      disposition = 'generation_failed';
      completion = 'evidenced';
      break;
    case 'status_only':
      disposition = 'unproven_completion';
      break;
    case 'timeout':
    case 'transport_failure':
      disposition = reply.kind;
      break;
    default: {
      const observed = await runScreeningV3Offline({
        request,
        invoke: () => Promise.resolve(reply),
        signal: time.signal,
        now: time.monotonicNow,
        deadlineMs: time.executionDeadlineMs,
        cleanupDeadlineMs: time.finalizationDeadlineMs,
      });
      disposition = attemptDisposition(observed);
      completion = observed.completion;
      decoded = observed.decoded;
      break;
    }
  }

  return {
    attemptId,
    disposition,
    completion,
    envelope: decoded?.envelope ?? null,
    ...(reply.kind === 'evidenced_generation_failure'
      ? { generationEvidence: reply }
      : {}),
    participants: context.vacancies.map(({ id, basis }, index) => {
      const caseId = group.caseIds[index];
      if (!caseId) {
        throw new Error('Missing admitted evaluation case');
      }
      const observed = decoded?.observations.find((row) => row.id === id);
      return {
        caseId,
        admittedBasis: basis,
        id,
        present: observed?.present ?? false,
        structuralValid: observed?.structuralValid ?? false,
        rawOutcome: observed?.rawOutcome ?? null,
        validation: observed?.validation ?? null,
        factualEvidence: observed?.factualEvidence ?? [],
      };
    }),
  };
}

function prepareGroup(
  profile: CandidateProfileV1,
  byCase: ReadonlyMap<string, EvaluationCase>,
  caseIds: readonly string[],
) {
  const bases = [];
  for (const id of caseIds) {
    const entry = byCase.get(id);
    if (!entry) {
      return undefined;
    }
    const basis = prepareScreeningBasis(profile, entry.vacancy);
    if (basis.kind !== 'ok') {
      return undefined;
    }
    bases.push(basis.value);
  }
  const context = prepareScreeningContextV3(profile, bases);
  if (context.kind !== 'ok') {
    return undefined;
  }
  const request = buildScreeningRequestV3(context.value, scriptedProfile);
  if (request.kind === 'ok') {
    return { context: context.value, request: request.value };
  }
  return undefined;
}

export async function executeScreeningEvaluationV3(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  groups: readonly EvaluationGroupV3[],
  time: EvaluationTime,
): Promise<Result<EvaluationTraceV3>> {
  const input = evaluationInputsSchema.safeParse(inputs);
  const scripts = groupsSchema.safeParse(groups);
  const start = time.monotonicNow();
  if (!input.success || !scripts.success) {
    return catalogProblem();
  }
  if (
    ![start, time.executionDeadlineMs, time.finalizationDeadlineMs].every(
      Number.isFinite,
    ) ||
    time.finalizationDeadlineMs < time.executionDeadlineMs
  ) {
    return {
      kind: 'unresolved',
      problem: { code: 'invalid_execution_budget', field: 'evaluation' },
    };
  }
  const { cases, asOf, cohort, revision } = input.data;
  const byCase = indexRows(cases);
  const grouped = scripts.data.flatMap(({ caseIds }) => caseIds);
  if (
    new Set(grouped).size !== grouped.length ||
    grouped.some((id) => !byCase.has(id))
  ) {
    return catalogProblem();
  }

  const dispositions = new Map<
    string,
    EvaluationTraceV3['cases'][number]['disposition']
  >(
    cases.map((entry) => [
      entry.caseId,
      isEligible(entry, asOf) ? 'pending' : 'deferred',
    ]),
  );
  const attempts: EvaluationAttemptV3[] = [];
  const isOpen = () => {
    const current = time.monotonicNow();
    return (
      !time.signal.aborted &&
      current >= start &&
      current < time.executionDeadlineMs
    );
  };
  for (const group of scripts.data) {
    const canPrepare =
      isOpen() &&
      group.caseIds.every((id) => dispositions.get(id) === 'pending');
    const prepared = canPrepare
      ? prepareGroup(profile, byCase, group.caseIds)
      : undefined;
    if (!prepared || !isOpen()) {
      for (const caseId of group.caseIds) {
        dispositions.set(caseId, 'deferred');
      }
      continue;
    }
    const attempt = await observeAttempt(
      'attempt-' + String(attempts.length + 1),
      prepared.context,
      prepared.request,
      group,
      time,
    );
    attempts.push(attempt);
    for (const row of attempt.participants) {
      dispositions.set(row.caseId, participantColumnV3(attempt, row));
    }
  }
  return {
    kind: 'ok',
    value: freezeScreeningData({
      schemaVersion: 3,
      mode: 'offline_scripted',
      cohort,
      revision,
      cases: [...dispositions].map(([caseId, disposition]) => ({
        caseId,
        disposition,
      })),
      attempts,
    }),
  };
}
