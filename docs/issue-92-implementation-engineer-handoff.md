# Implementation Engineer handoff — Issue #92 (Greenhouse Phase 2 Slice 2)

## Approved scope and baseline

- **Issue:** GitHub Issue #92 (`docs/greenhouse-phase2-slice2-issue-draft.md`), SHA-256: `3E127772A1BA89CA1AED85219F8149719D1F6DB0E3483C257AEB7157F7CF16E8`
- **Approved specifications:** [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Approved 2026-12-30) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Approved 2026-12-30, Phase 2)
- **Test Engineer handoff:** [issue-92-test-engineer-handoff.md](issue-92-test-engineer-handoff.md)
- **Base branch & SHA:** `main` (`69d6cec95632c6153fdc0bd7c18841840fe5ec7ce`)
- **Task branch:** `feat/issue-92-greenhouse-two-step`
- **Frozen test baseline commit SHA:** `46a54e44681063355e85ca1fd4041840fe5ec7ce`
- **Protected files (unchanged byte-for-byte):**
  - `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
  - `apps/worker/src/production-pipeline.test.ts`

## Implementation summary

- **`apps/worker/src/ingestion/sources/greenhouse-filter.ts` (new):** Dedicated pre-detail filter using token-boundary-safe normalized matching (`NON_TOKEN_RUN = /[^\p{L}\p{N}]+/gu`, zero user regex / ReDoS risk) for `departmentIncludeKeywords` (fail-open on missing/empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on missing/blank, multi-location support), and `titleExcludeKeywords`.
- **`apps/worker/src/ingestion/sources/greenhouse-wire.ts`:** Split lightweight index decoding (`decodeGreenhouseIndexPage` applying compiled `greenhouse-filter.ts`) and single job detail decoding (`decodeGreenhouseJobDetail`).
- **`apps/worker/src/ingestion/sources/greenhouse.ts`:** Switched `greenhouseFeedRequest` to lightweight `/v1/boards/<token>/jobs` (no `?content=true`), added `greenhouseDetailRequest`, implemented two-step detail fetching with inline `content` pass-through, cross-board `maxDetailFetches` cap (`DEFAULT_MAX_DETAIL_FETCHES = 300`), and per-job fault isolation (fatal/control errors still abort).
- **`apps/worker/src/ingestion/config.ts` & `run-feed.ts`:** Added optional `detailFetchesUsed?: number` on `PageResult`, tracked cross-board detail fetch usage across `runFixtureFeed`, and wired `fetchDetail` directly through `deps.attempt` (reusing `createHttpAttempt` SSRF/TLS/DNS/timeout/body-limit guards without per-job Firestore attempt journal writes).
- **`apps/worker/src/production-pipeline.ts`:** Extended `isAllowedTarget` via `isAllowedGreenhousePath` to allow `/v1/boards/<configuredToken>/jobs` and `/v1/boards/<configuredToken>/jobs/<numericId>` (`^[1-9]\d{0,18}$`) while rejecting unconfigured tokens, non-numeric/zero/leading-zero/oversized IDs, extra segments, path traversal, other hosts, HTTP, and `phase: 'status'`.
- **`docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`:** Synchronized Greenhouse Phase 2 two-step strategy, `prefilter`, `prefilteredCount`, and `maxDetailFetches` documentation using synthetic examples only (`acmecloud`).

## Acceptance and verification

- **Frozen baseline integrity:** `git diff 46a54e44681063355e85ca1fd4041840fe5ec7ce -- apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` → **0 lines changed**.
- **Pre-implementation RED:** Recorded in [issue-92-test-engineer-handoff.md](issue-92-test-engineer-handoff.md) (7 failed | 7 passed across both protected test files).
- **Final frozen & regression tests:**
  - `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/ apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/prefilter.test.ts apps/worker/src/screening/deduplication.test.ts` → **19 passed (19 files), 312 passed (312 tests)**.
  - Includes AC-1, AC-2, TR-1 (`greenhouse-feed.test.ts`: 8/8 passed) and AC-3 (`production-pipeline.test.ts`: 6/6 passed).
- **Repository checks & build:**
  - `pnpm.cmd exec prettier --check .` (inside `pnpm.cmd check`) → **passed**.
  - `pnpm.cmd exec eslint --max-warnings=0` on all 6 modified TypeScript files → **passed (0 errors, 0 warnings)**.
  - `pnpm.cmd run lint:architecture` → **Architecture boundaries passed.**
  - `pnpm.cmd run lint:skills` → **Skill identities, references and canonical templates passed.**
  - `pnpm.cmd run typecheck` → **passed** across all 5 workspace projects (`packages/core`, `packages/agent`, `packages/firestore`, `apps/worker`, `apps/web`).
  - `pnpm.cmd run build` → **passed** across all 5 workspace projects (`core`, `agent`, `firestore`, `web` Next.js 16.4.6, `worker`).
- **Omitted/limited local check:** Full-workspace `eslint --max-warnings=0 .` inside `pnpm.cmd check` exited with code `134` (Node.js default 2 GB heap OOM in the local Windows sandbox). Targeted ESLint on all modified files passed with 0 warnings; full-workspace ESLint runs in GitHub Actions CI.

## GREEN-to-REFACTOR review

Reviewed `greenhouse-filter.ts`, `greenhouse-wire.ts`, `greenhouse.ts`, `config.ts`, `run-feed.ts`, and `production-pipeline.ts` after GREEN:

- **Fixed during verification:** Added `| undefined` to optional properties in `GreenhouseIndexFilters` and `GreenhouseReadOptions` to satisfy `exactOptionalPropertyTypes: true`.
- **Complexity & boundaries:** Kept `greenhouse-filter.ts` self-contained rather than modifying `apps/worker/src/screening/prefilter.ts`, preserving Issue #92's strict file boundary. Reused `deps.attempt` for detail fetches instead of adding per-job Firestore attempt journal transactions (avoiding hundreds of unnecessary writes/day while preserving SSRF/TLS/DNS/timeout/body-limit enforcement).
- **No modifications** to `jobicy.ts`, `himalayas.ts`, `apps/web`, `packages/agent`, `packages/firestore`, or Terraform.

## Pull Request and GitHub Actions

- **PR URL & latest head SHA:** Pending commit, push, and PR creation (owner pre-commit review gate).
- **CI checks:** Pending PR creation.

## Owner review and limitations

- Live Greenhouse API verification against a real curated `workerConfig/active` board list (kept outside Git) remains an owner-run step outside this offline implementation task.
- Awaiting owner review before merge; no next task started.
