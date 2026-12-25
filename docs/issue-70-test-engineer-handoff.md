# Test Engineer handoff — Issue #70

## Approved scope and Git references

- **Issue:** `#70` — `feat(worker): wire production Cloud Run Job ingestion and direct ranking pipeline` (<https://github.com/strakhovdenya/job-scout/issues/70>), approved by owner for Session 1 (Test Engineer) execution.
- **Base branch and full SHA:** `origin/main` at `7ab71ac27df03ab8e9ccd77f087164cd24782553`
- **Task branch:** `test/70-cloud-run-worker-entrypoint`
- **Published frozen test baseline SHA:** `11d1d5244ca96e952f17fe5115ebefc1ff560288` (`test: add config docId traversal checks for issue 70`, replacing `4ac69bfd17fe774f4d21011e7029446d941d50b5` after owner-approved Issue #70 amendment adding `JOBSCOUT_WORKER_CONFIG_DOC` traversal checks, `Prohibitions`, and `Priority order and trade-offs`; pushed to `origin/test/70-cloud-run-worker-entrypoint`, no PR created)
- **Authorized branch-only process commit:** `f20d8f029dc04622440fa0f30636f53b5653c906` (`chore: strengthen AI workflow rules, templates, skills and hooks`) was explicitly authorized by the owner on this branch; Session 2 must leave those files untouched and keep implementation changes strictly within Issue `#70` `Affects`.

## Protected files

Each path below belongs to the frozen test baseline at `11d1d5244ca96e952f17fe5115ebefc1ff560288` and must not be weakened or altered in Session 2 without explicit owner approval:

- `packages/core/src/worker-config.test.ts` (new)
- `apps/worker/src/ingestion/run.test.ts` (existing 23 frozen tests preserved byte-for-byte; 1 new production ingestion test appended)
- `apps/worker/src/worker.test.ts` (existing 3 bootstrap tests preserved byte-for-byte; 2 new production pipeline and fail-closed/SIGTERM tests appended)
- `packages/firestore/src/worker-store.integration.test.ts` (new)

No production code, no nonfunctional scaffolding, and nothing under `apps/worker/src/manual-foreground/*` were modified.

## Acceptance criteria and RED evidence

| Criterion                       | Protected test file and exact test name                                                                                                   | Command                                                                                                                                                                    | Expected RED                                                                                                                                     | Observed result and reason                                                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1, TR-1, INV-1               | `packages/core/src/worker-config.test.ts` — `"validates production worker config and rejects forbidden states"`                           | `pnpm vitest run --project unit packages/core/src/worker-config.test.ts`                                                                                                   | Missing-contract RED (`workerJobConfigSchema` and `loadWorkerJobEnv` not yet exported from `@job-scout/core`)                                    | **Missing-contract RED:** `TypeError: Cannot read properties of undefined (reading 'safeParse')` at `worker-config.test.ts:169`                                         |
| AC-2, TR-2, INV-1, INV-2        | `apps/worker/src/ingestion/run.test.ts` — `"admits permitted production ingestion targets and rejects blocked policies"`                  | `pnpm vitest run --project unit apps/worker/src/ingestion/run.test.ts`                                                                                                     | Behavioral RED (`resolveSourceSettings` blocks `live_integration` and `runIngestionPass` rejects `mode: 'production'`)                           | **Behavioral RED:** `AssertionError: expected 'live_mode_blocked' to be null` at `run.test.ts:845` (all 23 pre-existing tests in the file passed)                       |
| AC-3, TR-3, INV-2, INV-3, INV-5 | `apps/worker/src/worker.test.ts` — `"executes end-to-end production pipeline and records non-sensitive run summary"`                      | `pnpm vitest run --project unit apps/worker/src/worker.test.ts`                                                                                                            | Behavioral RED (`runWorker` runs bootstrap only and never invokes production ingestion, deduplication, direct ranking, or `workerRuns` summary)  | **Behavioral RED:** `AssertionError: expected [] to deeply equal [ 'jobicy', 'himalayas' ]` at `worker.test.ts:220` (all 3 pre-existing offline bootstrap tests passed) |
| AC-4, TR-3, INV-1, INV-4, INV-5 | `apps/worker/src/worker.test.ts` — `"fails closed on invalid production prerequisites and handles SIGTERM gracefully"`                    | `pnpm vitest run --project unit apps/worker/src/worker.test.ts`                                                                                                            | Behavioral RED (`runWorker` does not validate `GEMINI_API_KEY` / `workerConfig` or handle `SIGTERM` abort `143` + lock release)                  | **Behavioral RED:** `AssertionError: expected +0 to be 1` at `worker.test.ts:371` (exited `0` when `GEMINI_API_KEY` was missing in `live_integration`)                  |
| AC-5, TR-4, INV-6               | `packages/firestore/src/worker-store.integration.test.ts` — `"reads worker config, lists dataset candidates, and persists run summaries"` | `pnpm vitest run --project integration packages/firestore/src/worker-store.integration.test.ts` (against local Firestore Emulator `127.0.0.1:8080`, `demo-job-scout-test`) | Missing-contract RED (`readWorkerJobConfig`, `listActiveDatasetCandidates`, `saveWorkerRunSummary` not yet exported from `@job-scout/firestore`) | **Missing-contract RED:** `TypeError: readWorkerJobConfig is not a function` at `worker-store.integration.test.ts:178`                                                  |
| AC-6                            | Documentation (`docs/architecture.md`, `docs/local-development.md`)                                                                       | Verified in Session 2 (Implementation Engineer)                                                                                                                            | N/A (doc criterion)                                                                                                                              | Deferred to Session 2 per workflow                                                                                                                                      |

### Unrelated existing regression results

- **Unit regression suite:** `pnpm vitest run --project unit` — `72` unrelated test files (`721` tests) **passed**; all `26` pre-existing tests inside `run.test.ts` (`23`) and `worker.test.ts` (`3`) **passed**. Note: 2 unrelated local filesystem publication test files (`private-report-publication.test.ts` and `private-report-publication.supplementary.test.ts`) failed inside the Windows sandbox with `EPERM: operation not permitted, symlink` (Windows sandbox restriction unrelated to Issue #70).
- **Firestore integration regression:** `pnpm vitest run --project integration packages/firestore/src/firestore.integration.test.ts` — `1` file (`3` tests) **passed**.
- **Architecture boundaries:** `pnpm lint:architecture` — **passed** (`Architecture boundaries passed.`).

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, `typescript-engineering`, `firestore`, and `full-code-review` (`code-review` + `ai-code-review`) before committing the frozen baseline:

- **Scenario names & coverage:** All 5 protected tests use the exact verification names from Issue `#70` (`AC-1`..`AC-5`, `TR-1`..`TR-4`) and explicitly exercise positive, negative, boundary, lock contention, `aiBudget`, fail-closed, `SIGTERM` (`143`), and zero-secret/profile/vacancy-text leakage (`INV-1`..`INV-6`) paths.
- **Determinism:** All tests are strictly offline with injected `now`, `utcNow`, `wait`, `createRunId`, `AbortController`, in-memory `DirectRankStore`, local ephemeral `127.0.0.1:0` HTTPS mock server with synthetic TLS fixtures, and Firestore Emulator resets in `beforeEach` / `afterAll`.
- **Concrete findings fixed before freeze:**
  1. `packages/firestore/src/worker-store.integration.test.ts`: Caught `successfulFinish()` being called as a function instead of passed as a `RunConclusion` value; fixed to `successfulFinish`. Also removed an unnecessary `zod` import (not a direct dependency of `packages/firestore`) in favor of a focused type guard + `candidateProfileSchema.parse`.
  2. `apps/worker/src/worker.test.ts`: Removed non-null `!` assertions (`fixturePolicy` / narrowed `himalayasTestSettings.policy`), eliminated `store: {} as DirectRankStore` and `server.address() as AddressInfo` casts, and added explicit typing on `runSourceIngestion: ({ source }: { source: string })`.
  3. `apps/worker/src/worker.test.ts` (SIGTERM scenario): Moved `controller.abort(143)` from `listActiveDatasetCandidates` into `directRankStore.readDailyUsage` (after `acquireJobLock` succeeds inside `runDirectRanking`) and replaced a conditional lock-release check with unconditional assertions (`expect(memory.getAcquiredCount()).toBe(1)`, `expect(releaseSpy).toHaveBeenCalledTimes(1)`, `expect(memory.locks.size).toBe(0)`).
  4. `packages/core/src/worker-config.test.ts`: Replaced `JSON.parse(...) as { profile: unknown }` with `z.object({ profile: candidateProfileSchema }).parse(...)`.
- **Complexity justification (KISS / YAGNI):** No shared cross-package test framework or speculative abstractions were introduced. Small, single-file helpers (`createMemoryDirectStore`, `withMockGeminiServer`, `makeProductionCandidate`, `seedIngestedVacancy`) stay colocated with their test file.
- **Formatting and lint evidence:**
  - `pnpm exec prettier --check packages/core/src/worker-config.test.ts apps/worker/src/ingestion/run.test.ts apps/worker/src/worker.test.ts packages/firestore/src/worker-store.integration.test.ts` — **passed** (`All matched files use Prettier code style!`).
  - `pnpm exec eslint apps/worker/src/ingestion/run.test.ts apps/worker/src/worker.test.ts` — **passed** (`0` errors, `0` warnings).
  - `pnpm exec eslint packages/core/src/worker-config.test.ts packages/firestore/src/worker-store.integration.test.ts` — only `@typescript-eslint/no-unsafe-*` errors from the intentionally missing Session 2 exports (`workerJobConfigSchema`, `loadWorkerJobEnv`, `readWorkerJobConfig`, `listActiveDatasetCandidates`, `saveWorkerRunSummary`); zero style, logic, or unrelated lint errors.

## Owner review and readiness

- **Readiness:** Ready for owner handoff review and Session 2 (`implementation-engineer`) in a fresh conversation on branch `test/70-cloud-run-worker-entrypoint`.
- **Known limitations:**
  - Local Firestore Emulator tests do not reproduce Cloud IAM/security rules, real Cloud Firestore composite-index enforcement, production transaction contention, or Cloud Run Job container `SIGTERM` PID-1 signal delivery. Those remain covered by code inspection and the owner's manual Docker/Cloud verification in Issue `#70`.
  - `apps/worker/src/worker.integration.test.ts` (optional supplementary end-to-end emulator rehearsal listed in Issue `#70` Affects) can be added by Session 2 alongside the frozen baseline without modifying the 4 protected test files.
- **Points for owner review:**
  - Confirm the exact `WorkerDependencies.production` seam shape in `apps/worker/src/worker.test.ts` and the `VerifiedProductionTarget` shape (`{ environment: 'production', projectId }`) in `apps/worker/src/ingestion/run.test.ts` match your expectations before starting Session 2.
