# Test Engineer handoff — Issue #92 (Greenhouse Phase 2 Slice 2)

## Approved scope and Git references

- **Issue:** GitHub Issue #92 (`docs/greenhouse-phase2-slice2-issue-draft.md`), SHA-256: `3E127772A1BA89CA1AED85219F8149719D1F6DB0E3483C257AEB7157F7CF16E8`
- **Approved specifications:** [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Approved by owner, 2026-12-30, `FR-2`, `FR-3`, `AC-2`, `AC-3`, `AC-4`, `AC-6`) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Approved by owner, 2026-12-30, Phase 2)
- **Base branch:** `main`
- **Full base commit SHA:** `69d6cec95632c6153fdc0bd7c188418e970b57d1`
- **Task branch:** `feat/issue-92-greenhouse-two-step`
- **Published frozen test baseline commit SHA:** `46a54e44681063355e85ca1fd4041840fe5ec7ce`

## Protected files

Each path below is part of the frozen test baseline at commit `46a54e44681063355e85ca1fd4041840fe5ec7ce` (zero production files modified; zero nonfunctional scaffolding added):

- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- `apps/worker/src/production-pipeline.test.ts`

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                                               | Command                                                                                                                                         | Expected RED                                                                                                                                                                                    | Observed result and reason                                                                                                                                                                           |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"filters lightweight Greenhouse board entries by department, location, and title before detail fetch"` | `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` | Behavioral RED: adapter still requests `?content=true`, does not evaluate `departmentExcludeKeywords`/`locationIncludeKeywords`/`titleExcludeKeywords`, and does not fetch `/jobs/<id>` details | **FAILED (Behavioral RED):** `AssertionError: expected 'failed' to be 'success'` at `greenhouse-feed.test.ts:868` (requests `?content=true` instead of lightweight `/jobs` + filtered `/jobs/<id>`). |
| AC-2      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"fetches Greenhouse job details only for filtered candidates and isolates single-job failures"`        | `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` | Behavioral RED: adapter does not perform two-step `/jobs` → `/jobs/<id>` fetching or per-job fault isolation                                                                                    | **FAILED (Behavioral RED):** `AssertionError: expected 'failed' to be 'success'` at `greenhouse-feed.test.ts:979`.                                                                                   |
| TR-1      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"respects maxDetailFetches budget cap cleanly across boards"`                                          | `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` | Behavioral RED: adapter does not perform two-step detail fetching or enforce `maxDetailFetches` budget cap across boards                                                                        | **FAILED (Behavioral RED):** `AssertionError: expected 'failed' to be 'success'` at `greenhouse-feed.test.ts:1110`.                                                                                  |
| AC-3      | `apps/worker/src/production-pipeline.test.ts` — `"allows configured Greenhouse job detail URLs and rejects invalid detail paths"`                                     | `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` | Behavioral RED: `isAllowedTarget` currently rejects `/v1/boards/<configuredToken>/jobs/<numericId>`                                                                                             | **FAILED (Behavioral RED):** `AssertionError: configured board numeric job detail: expected false to be true` at `production-pipeline.test.ts:905`.                                                  |

### Phase 1 → Phase 2 aligned pre-existing assertions (also Behavioral RED until implementation)

Three pre-existing tests in `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` had their Phase 1 `?content=true` URL expectations updated to lightweight `/v1/boards/<token>/jobs` (without `?content=true`) so the frozen baseline is internally consistent with Phase 2 (`FR-3`):

- `"decodes HTML-escaped descriptions and quarantines malformed job items"` — **FAILED (Behavioral RED)** at `greenhouse-feed.test.ts:264` (`url` still ends with `?content=true`).
- `"isolates single-board 404/5xx failures and fails source when zero boards succeed"` — **FAILED (Behavioral RED)** at `greenhouse-feed.test.ts:571` (`visitedUrls[0]` still ends with `?content=true`).
- `"treats empty valid board as healthy and advances to next board"` — **FAILED (Behavioral RED)** at `greenhouse-feed.test.ts:693` (`requests` still end with `?content=true`).

One pre-existing case in `apps/worker/src/production-pipeline.test.ts` (`"enforces Greenhouse SSRF allowlist and ingests enabled Greenhouse boards offline"`) replaced the Phase 1 `'unexpected subpath'` URL `/v1/boards/acmecloud/jobs/10042` (which Phase 2 now explicitly allows in AC-3) with `/v1/boards/acmecloud/departments`; all 5 pre-existing tests in `production-pipeline.test.ts` pass.

### Combined new-test and regression summary

- Combined command: `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts`
  - **Result:** 2 test files failed — **7 failed | 7 passed (14 tests)**. Zero missing-module or syntax/type failures; all 7 failures are expected Behavioral RED.
- Unrelated regression command: `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/prefilter.test.ts apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/config.test.ts packages/core/src/ingestion/source-settings.test.ts`
  - **Result:** 4 passed (4 files), **94 passed (94 tests)**.
- Workspace typecheck: `pnpm.cmd typecheck` — **passed** across all 5 workspace packages/apps (`packages/core`, `packages/agent`, `packages/firestore`, `apps/worker`, `apps/web`).

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, and `typescript-engineering` guidance before freezing:

- **Scenario names:** All four new test names match the exact `Verify:` strings in `docs/greenhouse-phase2-slice2-issue-draft.md` verbatim.
- **Public contract boundaries (no invented internal signatures):** AC-1, AC-2, and TR-1 exercise the approved `runFixtureFeed` + `SettingsFor<'greenhouse'>` public ingestion seam rather than coupling to an unapproved internal `greenhouse-filter.ts` function signature, allowing the Implementation Engineer to design `greenhouse-filter.ts` and `readGreenhousePage`'s detail seam cleanly while proving end-to-end pre-detail filtering, per-job fault isolation, and `maxDetailFetches` enforcement.
- **Visible inputs & synthetic fixtures:** 100% synthetic data (`acmecloud`, `example-platform`, `5001`–`5009`, `6001`–`6006`, `7001`–`7004`, `10042`, `9876543210`). Zero real company lists or personal data.
- **Expectation precision:** Covers `departmentIncludeKeywords` (fail-open on empty/missing), `departmentExcludeKeywords` (override on mixed departments), `locationIncludeKeywords` (fail-open on missing, multi-location `"Barcelona; Berlin, Germany"`), `titleExcludeKeywords` with whole-token boundary safety (`rf` vs `Performance Engineer`, `vp` vs `MVP Platform Engineer`), zero per-job Firestore attempt reservations (`getReservedAttempts() === 1`), per-job fault isolation (`404`, `503`/transport, invalid JSON), inline `content` normalization without redundant detail fetch or budget consumption, cross-board `maxDetailFetches` cap, and `isAllowedTarget` + `createHttpAttempt` SSRF/redirect boundaries for detail paths.
- **Formatting, lint, and review evidence:**
  - `pnpm.cmd exec prettier --write apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` → **passed**.
  - `pnpm.cmd exec eslint --max-warnings=0 apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` → **0 errors, 0 warnings**.
  - `pnpm.cmd typecheck` → **passed** across all workspace packages.
  - Full Code Review (`code-review` + `ai-code-review`) completed before commit: **0 Red Flags**, verdict **Ready to commit**.

## Owner review and readiness

- **Status:** **Ready for owner handoff review** and fresh Implementation Engineer session.
- **Implementation notes:**
  - Create `apps/worker/src/ingestion/sources/greenhouse-filter.ts` implementing token-boundary-safe filtering for `departmentIncludeKeywords` (fail-open on empty/missing), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on empty/missing), and `titleExcludeKeywords`.
  - Update `apps/worker/src/ingestion/sources/greenhouse-wire.ts`, `greenhouse.ts`, `apps/worker/src/ingestion/config.ts`, and `apps/worker/src/ingestion/run-feed.ts` for two-step `/v1/boards/<token>/jobs` (no `?content=true`) → filter → `/v1/boards/<token>/jobs/<id>` via injected SSRF-guarded `fetchDetail` (backed by `deps.attempt` without per-job Firestore attempt journal reservations), with inline `content` pass-through, per-job fault isolation (`404`/`5xx`/timeout/invalid JSON), and `maxDetailFetches` budget cap (default `300` when omitted).
  - Extend `isAllowedTarget` in `apps/worker/src/production-pipeline.ts` to allow `/v1/boards/<configuredToken>/jobs` and `/v1/boards/<configuredToken>/jobs/<numericId>` (`^[1-9]\d{0,18}$`) while rejecting unconfigured tokens, non-numeric/zero/leading-zero/oversized IDs, extra segments, path traversal, other hosts, HTTP, and redirects.
  - Sync `docs/architecture.md`, `docs/local-development.md`, and `docs/roadmap.md` (`AC-4`) with synthetic examples only.
- **Reminder:** Preserve both protected test files byte-for-byte at commit `46a54e44681063355e85ca1fd4041840fe5ec7ce` during implementation. See [Git verification](test-baseline.md).
