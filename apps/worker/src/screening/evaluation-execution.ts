import {
  buildScreeningRequest,
  createScriptedScreeningModel,
  runScreening,
  type ScreeningTelemetry,
} from '@job-scout/agent';
import {
  candidateProfileSchema,
  getCandidateProfileIdentity,
  hashIngestionJson,
  orderScreeningWork,
  prepareScreeningBasis,
  preScreenVacancy,
  type CandidateProfileV1,
  type Problem,
  type Result,
  type ScreeningBasisV1,
  type ScreeningWorkItem,
} from '@job-scout/core';
import {
  catalogProblem,
  evaluationInputsSchema,
  evaluationScriptsSchema,
  indexRows,
  joinedHeader,
  type EvaluationInputsV1,
  type EvaluationScriptsV1,
} from './evaluation-catalog-contracts.ts';
import type {
  EvaluationCaseResult,
  EvaluationRunV1,
  EvaluationTime,
} from './evaluation-result-contracts.ts';

function deferredCase(
  caseId: string,
  code: 'case_ineligible' | 'case_not_due' | 'case_expired',
): EvaluationCaseResult {
  return {
    caseId,
    kind: 'deferred',
    problem: { code, field: 'evaluation' },
    telemetry: null,
  };
}
function pendingCase(
  caseId: string,
  telemetry: ScreeningTelemetry | null = null,
): EvaluationCaseResult {
  return {
    caseId,
    kind: 'pending',
    problem: { code: 'command_budget', field: 'evaluation' },
    telemetry,
  };
}

function unresolvedCase(
  caseId: string,
  problem: Problem,
  telemetry: ScreeningTelemetry | null = null,
): EvaluationCaseResult {
  if (problem.code === 'refused') {
    return { caseId, kind: 'refused', problem, telemetry };
  }
  if (
    problem.code === 'request_too_large' ||
    problem.code === 'unsafe_input' ||
    (problem.code === 'projection_too_large' &&
      problem.field === 'vacancy.description')
  ) {
    return { caseId, kind: 'deferred', problem, telemetry };
  }
  return { caseId, kind: 'failed', problem, telemetry };
}

export async function executeScreeningEvaluation(
  profile: CandidateProfileV1,
  inputs: EvaluationInputsV1,
  scripts: EvaluationScriptsV1,
  time: EvaluationTime,
): Promise<Result<EvaluationRunV1>> {
  const checkedProfile = candidateProfileSchema.safeParse(profile);
  const checkedInputs = evaluationInputsSchema.safeParse(inputs);
  const checkedScripts = evaluationScriptsSchema.safeParse(scripts);
  if (
    !checkedProfile.success ||
    !checkedInputs.success ||
    !checkedScripts.success
  ) {
    return catalogProblem();
  }
  const input = checkedInputs.data;
  const replies = checkedScripts.data;
  const repliesByCase = indexRows(replies.cases);
  if (
    !joinedHeader(input, replies) ||
    input.cases.length !== replies.cases.length ||
    input.cases.some(({ caseId }) => !repliesByCase.has(caseId))
  ) {
    return catalogProblem();
  }
  const profileIdentity = getCandidateProfileIdentity(checkedProfile.data);
  if (profileIdentity.kind !== 'ok') {
    return catalogProblem();
  }

  const run = {
    schemaVersion: input.schemaVersion,
    cohort: input.cohort,
    revision: input.revision,
    profileIdentity: profileIdentity.value,
    inputsHash: hashIngestionJson(input),
    scriptsHash: hashIngestionJson(replies),
  };
  const results: EvaluationCaseResult[] = [];
  const prepared = new Map<string, ScreeningBasisV1>();
  const work: ScreeningWorkItem[] = [];
  const operationalDeadline = Math.min(
    time.executionDeadlineMs,
    time.finalizationDeadlineMs - 250,
  );
  const cutoff = () =>
    time.signal.aborted || time.monotonicNow() >= operationalDeadline;
  for (const row of input.cases) {
    const { caseId, dueAt, eligibleAt, statusEligible, vacancy } = row;
    if (cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const expiresAt = vacancy.observation.expiresAt;
    if (!statusEligible) {
      results.push(deferredCase(caseId, 'case_ineligible'));
      continue;
    }
    if (expiresAt !== null && expiresAt <= input.asOf) {
      results.push(deferredCase(caseId, 'case_expired'));
      continue;
    }
    if (dueAt > input.asOf || eligibleAt > input.asOf) {
      results.push(deferredCase(caseId, 'case_not_due'));
      continue;
    }
    const basis = prepareScreeningBasis(checkedProfile.data, vacancy);
    if (basis.kind !== 'ok') {
      results.push(unresolvedCase(caseId, basis.problem));
      continue;
    }
    const triage = preScreenVacancy(basis.value);
    if (triage.kind !== 'ok') {
      results.push(unresolvedCase(caseId, triage.problem));
      continue;
    }
    const disposition = triage.value;
    if (disposition.kind === 'hard_conflict') {
      results.push({
        caseId,
        kind: 'decision',
        decision: disposition.decision,
        telemetry: null,
      });
    } else if (disposition.kind === 'professional_out_of_scope') {
      results.push({
        caseId,
        kind: disposition.kind,
        proof: disposition.proof,
        telemetry: null,
      });
    } else {
      prepared.set(caseId, basis.value);
      work.push({
        caseId,
        dueAt,
        eligibleAt,
        expiresAt,
        relevance: disposition.kind,
      });
    }
  }
  const order = orderScreeningWork(work, input.asOf);
  if (order.kind !== 'ok') {
    return catalogProblem();
  }
  let cleanupUncertain = false;
  for (const caseId of order.value.ordered) {
    if (cleanupUncertain || cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const basis = prepared.get(caseId);
    const script = repliesByCase.get(caseId)?.script;
    if (!basis || !script) {
      return catalogProblem();
    }
    const request = buildScreeningRequest(basis);
    if (request.kind !== 'ok') {
      results.push(unresolvedCase(caseId, request.problem));
      continue;
    }
    const model = createScriptedScreeningModel(script);
    if (model.kind !== 'ok') {
      return catalogProblem();
    }
    if (cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const executionDeadlineMs = Math.min(
      operationalDeadline,
      time.monotonicNow() + 2_000,
    );
    const execution = await runScreening({
      basis,
      request: request.value,
      model: model.value,
      signal: time.signal,
      now: time.monotonicNow,
      executionDeadlineMs,
      cleanupDeadlineMs: Math.min(
        operationalDeadline,
        executionDeadlineMs + 250,
      ),
    });
    const { telemetry } = execution;
    cleanupUncertain =
      telemetry.cleanup === 'failed' || telemetry.cleanup === 'timed_out';
    if (execution.kind === 'accepted') {
      results.push({
        caseId,
        kind: 'decision',
        decision: execution.decision,
        telemetry,
      });
    } else if (
      execution.problem.code === 'cancelled' ||
      (execution.problem.code === 'timeout' && cutoff())
    ) {
      results.push(pendingCase(caseId, telemetry));
    } else {
      results.push(unresolvedCase(caseId, execution.problem, telemetry));
    }
  }
  return { kind: 'ok', value: { ...run, cases: results } };
}
