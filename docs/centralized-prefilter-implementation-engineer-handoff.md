# Implementation Engineer handoff: Centralized Cross-Source Prefilter & Diagnostic Title Corpus

## Approved scope and baseline

- **Approved specification:**
  - PRD: [docs/centralized-prefilter-prd.md](centralized-prefilter-prd.md) (Approved owner, 2027-01-01)
  - Technical Plan: [docs/centralized-prefilter-technical-plan.md](centralized-prefilter-technical-plan.md) (Approved owner, 2027-01-01)
  - Issue draft: [docs/centralized-prefilter-issue-draft.md](centralized-prefilter-issue-draft.md) (Approved owner, 2027-01-01)
  - Test Engineer handoff: [docs/centralized-prefilter-test-engineer-handoff.md](centralized-prefilter-test-engineer-handoff.md)
- **Base branch and commit SHA:** `main` @ `70a97577143c77fcd2510bb2181355086b925192`
- **Task branch:** `feat/centralized-prefilter`
- **Original frozen test baseline commit SHA:** `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`
- **Approved minimal baseline correction:** `apps/worker/src/screening/prefilter.test.ts` lines 100–103 — replaced nested ternary in `makeCandidate` with `overrides.seniority === undefined || overrides.seniority === null ? null : [...overrides.seniority]` to satisfy ESLint `no-restricted-syntax` (`Use explicit control flow for nested decisions`). Explicitly approved by owner on 2027-01-01; zero behavioral change.
- **Protected files:**
  - `packages/core/src/worker-config.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `packages/core/src/ingestion/source-settings.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `apps/worker/src/screening/prefilter.test.ts` (only the owner-approved 2-line lint fix above)
  - `apps/worker/src/screening/title-filter-corpus.fixture.json` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `apps/worker/src/screening/title-filter-corpus.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `apps/worker/src/ingestion/sources/himalayas-feed.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `apps/worker/src/ingestion/sources/jobicy-feed.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)
  - `apps/worker/src/production-pipeline.test.ts` (unchanged vs `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`)

## Acceptance and verification

- **Toolchain:** Node `v24.22.3`, pnpm `12.23.0` (Windows PowerShell sandbox).
- **Reproduced RED:** Confirmed 5 behavioral failures and 2 missing-module failures (`Cannot find module '../ingestion/sources/candidate-filter.ts'`) against `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`.
- **Baseline comparison:** `git diff --stat 7395588a396365f3c1566f3d5b9d6193fd0ca7b3 -- <8 protected paths>` reported only `apps/worker/src/screening/prefilter.test.ts | 6 ++----`.
- **Targeted frozen & related test suite:** `pnpm.cmd exec vitest run packages/core/src/worker-config.test.ts packages/core/src/ingestion/source-settings.test.ts apps/worker/src/screening/prefilter.test.ts apps/worker/src/screening/title-filter-corpus.test.ts apps/worker/src/ingestion/sources/himalayas-feed.test.ts apps/worker/src/ingestion/sources/jobicy-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/ingestion/sources/ashby-feed.test.ts` → **9 passed (9 test files), 129 passed (129 tests)**.

| Criterion | Status | Evidence                                                                                      |
| --------- | ------ | --------------------------------------------------------------------------------------------- |
| AC-1      | Met    | `packages/core/src/worker-config.test.ts` passed (6/6)                                        |
| TR-2      | Met    | `packages/core/src/ingestion/source-settings.test.ts` passed (60/60)                          |
| AC-2      | Met    | `apps/worker/src/screening/prefilter.test.ts` passed (3/3)                                    |
| AC-3      | Met    | `apps/worker/src/ingestion/sources/himalayas-feed.test.ts` passed (7/7)                       |
| TR-1      | Met    | `apps/worker/src/ingestion/sources/jobicy-feed.test.ts` passed (30/30)                        |
| AC-4      | Met    | `apps/worker/src/production-pipeline.test.ts` passed (9/9)                                    |
| AC-5      | Met    | `apps/worker/src/screening/title-filter-corpus.test.ts` passed (1/1, `411 keep` / `817 drop`) |
| AC-6      | Met    | [docs/roadmap.md](roadmap.md) updated                                                         |

| Command                                                                            | Result                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd run format:check`                                                        | passed                                                                                                                                                                                                                                                                                                                                                                 |
| `NODE_OPTIONS='--max-old-space-size=4096' pnpm.cmd exec eslint --max-warnings=0 .` | passed (after approved fix in `prefilter.test.ts`)                                                                                                                                                                                                                                                                                                                     |
| `pnpm.cmd run lint:architecture`                                                   | passed                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm.cmd run lint:skills`                                                         | passed                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm.cmd run typecheck`                                                           | passed                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm.cmd build`                                                                   | passed                                                                                                                                                                                                                                                                                                                                                                 |
| Targeted unit suite (9 files)                                                      | passed (129/129 tests)                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm.cmd run test` (full unit suite, 96 files)                                    | 92/96 passed (802/810); 4 unrelated Windows-sandbox failures (`private-report-publication.test.ts` symlink EPERM / `withheld`, `private-report-publication.supplementary.test.ts` `nlink` / `withheld`, `craftsmanship.test.ts` 20s timeout under sandbox CPU, `manual-foreground/session.test.ts` CLI stderr/stdout timing). Verify clean on Linux GitHub Actions CI. |

## GREEN-to-REFACTOR review

Applied `clean-code-ts-react` and `code-simplifier` after GREEN:

- **Removed redundant helper:** Replaced local `normalizeValues` in `apps/worker/src/ingestion/sources/candidate-filter.ts` with the existing `normalizeKeywords` from `keyword-match.ts` (identical behavior, fewer lines, single normalization path).
- **Removed unnecessary type assertion:** Dropped the redundant `as ReadySourceSettings` cast in `apps/worker/src/ingestion/sources/registry.ts` on the `strategy.applyPrefilter === undefined` branch.
- **Preserved single-responsibility boundaries:** `greenhouse-filter.ts`, `ashby-filter.ts`, and `screening/prefilter.ts` are now thin field-extraction wrappers over `candidate-filter.ts`; `himalayas-wire.ts` and `jobicy-wire.ts` validate raw envelope, `over_delivery`, `jobCount`, and pagination cursors before prefiltering.
- **Verification after refactor:** `prettier`, `eslint --max-warnings=0 .`, and `prefilter.test.ts` passed; earlier full `lint:architecture`, `lint:skills`, `typecheck`, `build`, and all 9 targeted test suites passed cleanly.

## Pull Request and GitHub Actions

- Pending commit, push, and PR creation (will be updated immediately after owner pre-commit gate).

## Owner review and limitations

- Live production Firestore `workerConfig/active` was **not** modified in this session (separate owner-authorized operational step after deploying the PR).
- Full `pnpm test` on Windows sandbox had 4 unrelated filesystem/timing failures (`symlink` EPERM, `nlink`, timeout); Linux CI on the PR head is the authoritative check for the full suite.
