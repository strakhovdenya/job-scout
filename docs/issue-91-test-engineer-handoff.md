# Test Engineer handoff — Issue #91 (Greenhouse Phase 2 Slice 1)

## Approved scope and Git references

- **Issue:** GitHub Issue #91 (`docs/greenhouse-phase2-slice1-issue-draft.md`), SHA-256: `A88F682FED7C20B93DBAEBF5174817076A0B2C6192436FE6CE50C08D58A699B2`
- **Approved specifications:** [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Approved by owner, 2026-12-30, `FR-1`, `FR-4`, `AC-1`, `AC-5`) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Approved by owner, 2026-12-30, Phase 1)
- **Base branch:** `main`
- **Full base commit SHA:** `ff0608aa37b1cd08491e09b08354cffc239bedca`
- **Task branch:** `feat/issue-91-cross-source-prefilter`
- **Published frozen test baseline commit SHA:** `36605659f7ea3cba197c375cd792a352862246ed`

## Protected files

Each path below is part of the frozen test baseline at commit `36605659f7ea3cba197c375cd792a352862246ed` (zero production files modified; zero nonfunctional scaffolding added):

- `packages/core/src/worker-config.test.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `apps/worker/src/screening/prefilter.test.ts`
- `apps/worker/src/production-pipeline.test.ts`

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                            | Command                                                                                       | Expected RED                                                                                                      | Observed result and reason                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| AC-1      | `packages/core/src/worker-config.test.ts` — `"validates optional prefilter and defaults prefilteredCount to 0"`                                    | `pnpm.cmd exec vitest run --project unit packages/core/src/worker-config.test.ts`             | Behavioral RED: `workerJobConfigSchema` rejects `prefilter` and `workerRunSummarySchema` lacks `prefilteredCount` | **FAILED (Behavioral RED):** `AssertionError: expected false to be true` at `worker-config.test.ts:495`.   |
| TR-1      | `packages/core/src/ingestion/source-settings.test.ts` — `"validates optional Greenhouse Phase 2 filter and detail budget fields"`                  | `pnpm.cmd exec vitest run --project unit packages/core/src/ingestion/source-settings.test.ts` | Behavioral RED: `greenhouseFiltersSchema` / `greenhouseBudgetsSchema` reject Phase 2 optional fields              | **FAILED (Behavioral RED):** `AssertionError: expected false to be true` at `source-settings.test.ts:488`. |
| AC-2      | `apps/worker/src/screening/prefilter.test.ts` — `"excludes matching titles across all sources with token-boundary safety and fail-open locations"` | `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/prefilter.test.ts`         | Missing-contract RED: `apps/worker/src/screening/prefilter.ts` does not exist yet                                 | **FAILED (Missing-contract RED):** `Error: Cannot find module './prefilter.ts'`.                           |
| AC-3      | `apps/worker/src/production-pipeline.test.ts` — `"prefilters out-of-scope candidates before direct ranking and records prefilteredCount"`          | `pnpm.cmd exec vitest run --project unit apps/worker/src/production-pipeline.test.ts`         | Behavioral RED: `executeProductionPipeline` does not accept `prefilter` or filter before `runDirectRanking`       | **FAILED (Behavioral RED):** `AssertionError: expected 1 to be +0` at `production-pipeline.test.ts:852`.   |

### Combined new-test and regression summary

- Combined command: `pnpm.cmd exec vitest run --project unit packages/core/src/worker-config.test.ts packages/core/src/ingestion/source-settings.test.ts apps/worker/src/screening/prefilter.test.ts apps/worker/src/production-pipeline.test.ts`
  - **Result:** 4 test files failed — **3 failed | 62 passed (65 tests)** plus 1 missing-module suite (`prefilter.test.ts`). All 62 pre-existing tests passed.
- Unrelated regression command: `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
  - **Result:** 2 passed (2 files), **9 passed (9 tests)**.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, and `typescript-engineering` guidance before freezing:

- **Scenario names:** All four test names match the exact `Verify:` strings in `docs/greenhouse-phase2-slice1-issue-draft.md` verbatim.
- **Visible inputs & synthetic fixtures:** 100% synthetic data (`acmecloud`, `Acme Cloud`, `9101`–`9103`). Zero real company lists or personal data.
- **Expectation precision:** Covers backward compatibility (omitted `prefilter` / `prefilteredCount`), upper-bound rejections, short-token boundary safety (`rf` vs `Performance Engineer`, `vp` vs `DevOps`), multi-location matching (`Barcelona, Spain; Berlin, Germany`), fail-open unknown locations, structured country matching (`DE`), zero AI calls for excluded items, and exact `prefilteredCount` in `workerRuns`.
- **Formatting, lint, and review evidence:**
  - `prettier --write` on all 4 test files → **passed** (0 formatting diffs).
  - `pnpm.cmd exec eslint --max-warnings=0 packages/core/src/worker-config.test.ts packages/core/src/ingestion/source-settings.test.ts apps/worker/src/production-pipeline.test.ts` → **0 errors, 0 warnings**.
  - Full Code Review (`code-review` + `ai-code-review`) completed before commit: **0 Red Flags**, verdict **Ready to commit**.

## Owner review and readiness

- **Status:** **Ready for owner handoff review** and fresh Implementation Engineer session.
- **Implementation notes:**
  - Add `workerPrefilterSchema` (`titleExcludeKeywords`, `locationIncludeKeywords`), optional `prefilter` on `workerJobConfigSchema`, and `prefilteredCount: z.int().min(0).default(0)` on `workerRunSummarySchema` in `packages/core/src/worker-config.ts` (and export `workerPrefilterSchema` / `WorkerPrefilter` from `packages/core/src/index.ts`).
  - Add optional `departmentExcludeKeywords` (max 32), `locationIncludeKeywords` (max 64), `titleExcludeKeywords` (max 100) to `greenhouseFiltersSchema` and optional `maxDetailFetches` (`1..500`) to `greenhouseBudgetsSchema` in `packages/core/src/ingestion/source-settings.ts`.
  - Implement `prefilterCandidates` in `apps/worker/src/screening/prefilter.ts` with token-boundary normalized matching (`" " + normalized + " "`) and fail-open unknown location handling, and wire it in `apps/worker/src/production-pipeline.ts` between `deduplicateByVacancy` and `runDirectRanking`.
- **Reminder:** Preserve all four protected test files byte-for-byte at commit `36605659f7ea3cba197c375cd792a352862246ed` during implementation. See [Git verification](test-baseline.md).
