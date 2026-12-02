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
  compareScreeningText,
  orderScreeningWork,
  prepareScreeningBasis,
  preScreenVacancy,
  type CandidateProfileV1,
  type Problem,
  type CandidateProfileIdentityV1,
  type Result,
  type ScreeningBasisV1,
  type ScreeningWorkItem,
  type Sha256,
} from '@job-scout/core';
import {
  catalogProblem,
  evaluationInputsSchema,
  evaluationScriptsSchema,
  indexRows,
  type CatalogHeader,
  type EvaluationInputsV1,
  type EvaluationScriptsV1,
} from './evaluation-catalog-contracts.ts';
import type {
  EvaluationCaseResult,
  EvaluationRunV1,
  EvaluationTime,
} from './evaluation-result-contracts.ts';

type UnresolvedRow = Extract<
  EvaluationCaseResult,
  { kind: 'pending' | 'deferred' | 'failed' | 'refused' }
>;
interface DecisionRow<Decision> {
  caseId: string;
  kind: 'decision';
  decision: Decision;
  telemetry: ScreeningTelemetry | null;
}
type ScopeRow = Extract<
  EvaluationCaseResult,
  { kind: 'professional_out_of_scope' }
>;
type WorkOrder = (
  work: readonly ScreeningWorkItem[],
  asOf: string,
) => Result<readonly string[]>;
type Attempt<Decision> =
  | { kind: 'accepted'; decision: Decision; telemetry: ScreeningTelemetry }
  | { kind: 'unresolved'; problem: Problem; telemetry: ScreeningTelemetry };
type ReplyCatalog<Version extends 1 | 2, Script> = Omit<
  CatalogHeader,
  'schemaVersion'
> & {
  schemaVersion: Version;
  cases: readonly { caseId: string; script: Script }[];
};
type OfflineRun<Version extends 1 | 2, Decision, Removal> = Omit<
  CatalogHeader,
  'schemaVersion'
> & {
  schemaVersion: Version;
  profileIdentity: CandidateProfileIdentityV1;
  inputsHash: Sha256;
  scriptsHash: Sha256;
  cases: readonly (DecisionRow<Decision> | UnresolvedRow | Removal)[];
};
interface DispatchBudget {
  signal: AbortSignal;
  now: () => number;
  executionDeadlineMs: number;
  cleanupDeadlineMs: number;
}
type PreparedAttempt<Decision> = (
  budget: DispatchBudget,
) => Promise<Attempt<Decision>>;

function deferredCase(
  caseId: string,
  code: 'case_ineligible' | 'case_not_due' | 'case_expired',
): UnresolvedRow {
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
): UnresolvedRow {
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
): UnresolvedRow {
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
  return executeOfflineEvaluation(
    checkedProfile.data,
    checkedInputs.data,
    checkedScripts.data,
    time,
    {
      order(work, asOf) {
        const order = orderScreeningWork(work, asOf);
        if (order.kind !== 'ok') {
          return order;
        }
        return { kind: 'ok', value: order.value.ordered };
      },
      triage(caseId, basis) {
        const triage = preScreenVacancy(basis);
        if (triage.kind !== 'ok') {
          return unresolvedCase(caseId, triage.problem);
        }
        const disposition = triage.value;
        if (disposition.kind === 'hard_conflict') {
          return {
            caseId,
            kind: 'decision',
            decision: disposition.decision,
            telemetry: null,
          };
        }
        if (disposition.kind === 'professional_out_of_scope') {
          return {
            caseId,
            kind: disposition.kind,
            proof: disposition.proof,
            telemetry: null,
          };
        }
        return disposition.kind;
      },
      prepare(basis, script) {
        const request = buildScreeningRequest(basis);
        if (request.kind !== 'ok') {
          return request;
        }
        const model = createScriptedScreeningModel(script);
        if (model.kind !== 'ok') {
          return null;
        }
        return {
          kind: 'ok',
          value: (budget) =>
            runScreening({
              ...budget,
              basis,
              request: request.value,
              model: model.value,
            }),
        };
      },
    },
  );
}

function orderEligibleCasesByAge(
  work: readonly ScreeningWorkItem[],
): Result<readonly string[]> {
  return {
    kind: 'ok',
    value: work
      .toSorted(
        (first, second) =>
          compareScreeningText(first.eligibleAt, second.eligibleAt) ||
          compareScreeningText(first.dueAt, second.dueAt) ||
          compareScreeningText(first.caseId, second.caseId),
      )
      .map(({ caseId }) => caseId),
  };
}

export async function executeOfflineEvaluation<
  Version extends 1 | 2,
  Script,
  Decision,
  Removal extends ScopeRow = never,
>(
  profile: CandidateProfileV1,
  input: EvaluationInputsV1,
  replies: ReplyCatalog<Version, Script>,
  time: EvaluationTime,
  policy: {
    order?: WorkOrder;
    triage?: (
      caseId: string,
      basis: ScreeningBasisV1,
    ) =>
      | ScreeningWorkItem['relevance']
      | DecisionRow<Decision>
      | UnresolvedRow
      | Removal;
    prepare: (
      basis: ScreeningBasisV1,
      script: Script,
    ) => Result<PreparedAttempt<Decision>> | null;
  },
): Promise<Result<OfflineRun<Version, Decision, Removal>>> {
  const repliesByCase = indexRows(replies.cases);
  if (
    input.cohort !== replies.cohort ||
    input.revision !== replies.revision ||
    input.cases.length !== replies.cases.length ||
    input.cases.some(({ caseId }) => !repliesByCase.has(caseId))
  ) {
    return catalogProblem();
  }
  const profileIdentity = getCandidateProfileIdentity(profile);
  if (profileIdentity.kind !== 'ok') {
    return catalogProblem();
  }

  const run = {
    schemaVersion: replies.schemaVersion,
    cohort: input.cohort,
    revision: input.revision,
    profileIdentity: profileIdentity.value,
    inputsHash: hashIngestionJson(input),
    scriptsHash: hashIngestionJson(replies),
  };
  const results: (DecisionRow<Decision> | UnresolvedRow | Removal)[] = [];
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
    const basis = prepareScreeningBasis(profile, vacancy);
    if (basis.kind !== 'ok') {
      results.push(unresolvedCase(caseId, basis.problem));
      continue;
    }
    const disposition =
      policy.triage?.(caseId, basis.value) ?? 'insufficient_evidence';
    if (typeof disposition !== 'string') {
      results.push(disposition);
    } else {
      prepared.set(caseId, basis.value);
      work.push({
        caseId,
        dueAt,
        eligibleAt,
        expiresAt,
        relevance: disposition,
      });
    }
  }
  const order = (policy.order ?? orderEligibleCasesByAge)(work, input.asOf);
  if (order.kind !== 'ok') {
    return catalogProblem();
  }
  let cleanupUncertain = false;
  for (const caseId of order.value) {
    if (cleanupUncertain || cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const basis = prepared.get(caseId);
    const script = repliesByCase.get(caseId)?.script;
    if (!basis || !script) {
      return catalogProblem();
    }
    const attempt = policy.prepare(basis, script);
    if (!attempt) {
      return catalogProblem();
    }
    if (attempt.kind !== 'ok') {
      results.push(unresolvedCase(caseId, attempt.problem));
      continue;
    }
    if (cutoff()) {
      results.push(pendingCase(caseId));
      continue;
    }
    const executionDeadlineMs = Math.min(
      operationalDeadline,
      time.monotonicNow() + 2_000,
    );
    const execution = await attempt.value({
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
