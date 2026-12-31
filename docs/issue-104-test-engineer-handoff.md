# Test Engineer handoff — Issue #104 (Ashby Source Slice 2)

## Approved scope and Git references

- **Issue:** [#104 — Ashby Source Slice 2: Pluggable SourceStrategy registry and Ashby feed strategy](https://github.com/strakhovdenya/job-scout/issues/104)
- **Approved PRD & Technical Plan:** [ashby-source-prd.md](ashby-source-prd.md) (Revision 1, approved 2026-12-31) and [ashby-source-technical-plan.md](ashby-source-technical-plan.md) (Revision 1, approved 2026-12-31); Issue draft: [ashby-source-slice2-issue-draft.md](ashby-source-slice2-issue-draft.md)
- **Base branch & SHA:** `main` at `20f56080dfea4dbba8fdced063328d87f2ce1500`
- **Task branch:** `feat/ashby-source-slice2`
- **Published frozen test commit SHA:** `25cb1da5dbef79a8e7d09cff8e03168520ce1d8f` (`test: define Ashby Slice 2 strategy registry and feed behavior`)

## Protected files

- `apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts`
- `apps/worker/src/ingestion/sources/ashby-feed.test.ts`
- `apps/worker/src/production-pipeline.test.ts`
- `apps/worker/src/screening/deduplication.test.ts`
- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`

No nonfunctional production scaffolding was added.

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                                       | Command                                                                                                                                                                                                                           | Expected RED                                                                                     | Observed result and reason                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1      | `apps/worker/src/ingestion/sources/ashby-feed.test.ts` — `"ingests listed Ashby jobs across boards with pre-filtering, URL and description fallbacks"`        | `pnpm exec vitest run apps/worker/src/ingestion/sources/ashby-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` | Missing-contract import RED until `apps/worker/src/ingestion/sources/ashby.ts` exists            | **Missing-contract import RED:** `Error: Cannot find module './ashby.ts' imported from apps/worker/src/ingestion/sources/ashby-feed.test.ts`.                                  |
| AC-2      | `apps/worker/src/ingestion/sources/ashby-feed.test.ts` — `"isolates failing Ashby boards and malformed job records while aborting on fatal errors"`           | Same Vitest command above                                                                                                                                                                                                         | Missing-contract import RED until `apps/worker/src/ingestion/sources/ashby.ts` exists            | **Missing-contract import RED:** `Error: Cannot find module './ashby.ts' imported from apps/worker/src/ingestion/sources/ashby-feed.test.ts`.                                  |
| AC-3      | `apps/worker/src/production-pipeline.test.ts` — `"enforces Ashby SSRF allowlist and merges workerConfig.prefilter via SourceStrategy registry"`               | Same Vitest command above + `pnpm --filter @job-scout/worker typecheck`                                                                                                                                                           | Missing-contract import & type RED until `sources/registry.ts` and `config.ts` support `'ashby'` | **Missing-contract import & type RED:** `Cannot find module './ingestion/sources/registry.ts'`; `tsc` also reports `TS2367` because `EffectiveSourceSettings` lacks `'ashby'`. |
| AC-4      | `apps/worker/src/screening/deduplication.test.ts` — `"prefers Ashby employer_ats record with description over aggregator duplicate and preserves alsoSeenOn"` | Same Vitest command above                                                                                                                                                                                                         | Regression guard (already satisfied by generic `employer_ats` preference in `deduplication.ts`)  | **Passed (5/5 tests in file):** verifies Ashby `employer_ats` wins over Himalayas/Jobicy with `alsoSeenOn` and does not override aggregator when description is missing.       |
| TR-1      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"preserves existing Greenhouse ingestion behavior through SourceStrategy registry"`            | Same Vitest command above                                                                                                                                                                                                         | Missing-contract import RED until `apps/worker/src/ingestion/sources/registry.ts` exists         | **Missing-contract import RED:** `Error: Cannot find module './registry.ts' imported from apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`.                          |

### Unrelated regression checks

- **Unrelated ingestion and core contract tests:** `pnpm exec vitest run apps/worker/src/ingestion/sources/jobicy-feed.test.ts apps/worker/src/ingestion/sources/himalayas-feed.test.ts packages/core/src/ingestion/source-settings.test.ts packages/core/src/worker-config.test.ts` → **99 passed (4 files, 0 failed)**.
- **Worker typecheck (`pnpm --filter @job-scout/worker typecheck`):** Failed only on expected missing Slice 2 contracts (`./ashby.ts`, `./registry.ts`, and `EffectiveSourceSettings['source']` missing `'ashby'`); zero unrelated or accidental type errors.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react` and `code-simplifier` before freezing, plus `full-code-review` (Standard + AI Review) at the pre-commit gate (0 Red Flags, `Ready to commit`):

- **Scenario names & traceability:** All five test names match Issue #104's `Verify:` lines verbatim (`AC-1`, `AC-2`, `AC-3`, `AC-4`, `TR-1`).
- **Visible inputs & expectation precision:** Synthetic inline payloads cover `isListed: false` exclusion, `department`/`team` include & exclude with fail-open on missing values, `location` + `secondaryLocations` matching with fail-open on missing values, token-boundary safety (`'ai'` vs `'email'`, `'rf'` vs `'performance'`), `jobUrl`→`applyUrl` fallback, `descriptionPlain`→sanitized `descriptionHtml`→`description_missing` fallback, unknown eligibility/language invariants (INV-4), isolated vs fatal board errors, malformed sibling item diagnostics, SSRF allow/deny matrix + redirect blocking, `workerConfig.prefilter` union merge, and cross-source `employer_ats` deduplication.
- **Determinism & hygiene:** 100% deterministic, offline, synthetic (`acme-cloud`, `example.io`, `migrated-board`, `corrupt-board`, `evil.example`), injected clocks and HTTP/DNS doubles, zero real company boards or personal data.
- **Fixture & helper responsibilities:** Extracted `apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts` (mirroring `greenhouse-feed/settings.ts`) to avoid duplicating `ashbyTestPolicy` and `ashbyTestSettings` across `ashby-feed.test.ts` and `production-pipeline.test.ts`. Kept `createAshbyFeedHarness` minimal with no unused detail-fetch options.
- **Lint & formatting evidence:**
  - `pnpm exec prettier --check apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts apps/worker/src/ingestion/sources/ashby-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` → **passed (`All matched files use Prettier code style!`)**.
  - `pnpm exec eslint apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts apps/worker/src/screening/deduplication.test.ts` → **passed (exit 0, 0 errors/warnings)**. (On the remaining 3 files, ESLint reported only cascading `@typescript-eslint/no-unsafe-*` errors from the not-yet-implemented `./ashby.ts`, `./registry.ts`, and `'ashby'` variant in `EffectiveSourceSettings`.)

## Owner review and readiness

- **Status:** Ready for owner handoff review and a fresh **Implementation Engineer** conversation on branch `feat/ashby-source-slice2` (frozen test baseline `25cb1da5dbef79a8e7d09cff8e03168520ce1d8f`).
- **Note for Implementation Engineer:** Preserve all 5 protected files unchanged; implement Slice 2 (`config.ts`, `keyword-match.ts`, `greenhouse-filter.ts`, `ashby-filter.ts`, `ashby-wire.ts`, `ashby-vacancy.ts`, `ashby.ts`, `registry.ts`, `run-feed.ts`, `production-pipeline.ts`, and docs updates) until all tests, `pnpm check`, `pnpm build`, and `pnpm lint:architecture` pass.
- **Next step:** Owner reviews this handoff and starts a fresh Implementation Engineer conversation for Issue #104 (do not implement in this Test Engineer conversation).
