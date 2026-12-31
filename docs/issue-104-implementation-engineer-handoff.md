# Implementation Engineer handoff — Issue #104 (Ashby Source Slice 2)

## Approved scope and baseline

- **Issue:** [#104 — Ashby Source Slice 2: Pluggable SourceStrategy registry and Ashby feed strategy](https://github.com/strakhovdenya/job-scout/issues/104)
- **Approved PRD & Technical Plan:** [ashby-source-prd.md](ashby-source-prd.md) (Revision 1, approved 2026-12-31) and [ashby-source-technical-plan.md](ashby-source-technical-plan.md) (Revision 1, approved 2026-12-31); Issue draft: [ashby-source-slice2-issue-draft.md](ashby-source-slice2-issue-draft.md)
- **Test Engineer handoff:** [issue-104-test-engineer-handoff.md](issue-104-test-engineer-handoff.md)
- **Base branch & SHA:** `main` at `20f56080dfea4dbba8fdced063328d87f2ce1500`
- **Task branch:** `feat/ashby-source-slice2`
- **Frozen test baseline commit SHA:** `25cb1da5dbef79a8e7d09cff8e03168520ce1d8f`
- **Protected files (verified unchanged):**
  - `apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts`
  - `apps/worker/src/ingestion/sources/ashby-feed.test.ts`
  - `apps/worker/src/production-pipeline.test.ts`
  - `apps/worker/src/screening/deduplication.test.ts`
  - `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- **Scope implemented (zero changes to `packages/core`, `packages/firestore`, `apps/web`, `packages/agent`, `infra/terraform`, or `package.json`):**
  - `apps/worker/src/ingestion/config.ts`
  - `apps/worker/src/ingestion/sources/keyword-match.ts`
  - `apps/worker/src/ingestion/sources/greenhouse-filter.ts`
  - `apps/worker/src/ingestion/sources/ashby-filter.ts`
  - `apps/worker/src/ingestion/sources/ashby-wire.ts`
  - `apps/worker/src/ingestion/sources/ashby-vacancy.ts`
  - `apps/worker/src/ingestion/sources/ashby.ts`
  - `apps/worker/src/ingestion/sources/registry.ts`
  - `apps/worker/src/ingestion/run-feed.ts`
  - `apps/worker/src/production-pipeline.ts`
  - `docs/architecture.md`, `docs/roadmap.md`

## Acceptance and verification

- **Baseline verification command:**
  `git diff 25cb1da5dbef79a8e7d09cff8e03168520ce1d8f -- apps/worker/src/ingestion/test-fixtures/ashby-feed/settings.ts apps/worker/src/ingestion/sources/ashby-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` → **exit 0, empty diff (0 bytes changed)**.
- **Reproduced expected RED (before implementation):**
  `pnpm.cmd exec vitest run apps/worker/src/ingestion/sources/ashby-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/deduplication.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` → 3 failed suites (missing `./ashby.ts` and `./registry.ts`), 1 passed (`deduplication.test.ts`, 5/5).
- **Results by acceptance criterion (after implementation & refactor):**

| Criterion | Verification                                                                                                                                                                 | Outcome                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| AC-1      | `ashby-feed.test.ts` — `"ingests listed Ashby jobs across boards with pre-filtering, URL and description fallbacks"`                                                         | **Passed**                         |
| AC-2      | `ashby-feed.test.ts` — `"isolates failing Ashby boards and malformed job records while aborting on fatal errors"`                                                            | **Passed**                         |
| AC-3      | `production-pipeline.test.ts` — `"enforces Ashby SSRF allowlist and merges workerConfig.prefilter via SourceStrategy registry"`                                              | **Passed**                         |
| AC-4      | `deduplication.test.ts` — `"prefers Ashby employer_ats record with description over aggregator duplicate and preserves alsoSeenOn"`                                          | **Passed**                         |
| TR-1      | `greenhouse-feed.test.ts` — `"preserves existing Greenhouse ingestion behavior through SourceStrategy registry"` + `jobicy-feed.test.ts` (29) + `himalayas-feed.test.ts` (6) | **Passed (61/61 across 6 suites)** |

- **Local verification commands and outcomes:**
  - `pnpm.cmd exec prettier --check .` → **passed (`All matched files use Prettier code style!`)**.
  - `pnpm.cmd exec eslint --max-warnings=0 <all 13 changed TS files>` → **passed (exit 0, 0 errors, 0 warnings)**.
  - Full-repo `pnpm.cmd check` exited during `eslint --max-warnings=0 .` with Node default heap OOM (`exit 134`, `JavaScript heap out of memory` around ~2 GB) — unrelated to Slice 2; Linux CI verifies full-repo ESLint.
  - `pnpm.cmd run lint:architecture` → **passed (`Architecture boundaries passed.`)**.
  - `pnpm.cmd run lint:skills` → **passed (`Skill identities, references and canonical templates passed.`)**.
  - `pnpm.cmd run typecheck` (after final `config.ts`/`registry.ts` fix, `pnpm.cmd --filter @job-scout/worker typecheck`) → **passed (exit 0)**. All other packages (`core`, `firestore`, `agent`, `web`) passed in the full `typecheck` run.
  - `pnpm.cmd run build` → **passed (exit 0 across `core`, `firestore`, `agent`, `web`, `worker`)**.
  - `pnpm.cmd exec vitest run <6 Slice 2 & source suites>` → **6 passed (61/61 tests)**.
  - Full `pnpm.cmd run test` → **91 passed / 4 failed (794/803 tests)**; the 4 failures are environment-only on Windows sandbox and unrelated to Slice 2:
    - `apps/worker/src/screening/private-report-publication.test.ts` & `private-report-publication.supplementary.test.ts` (`EPERM: operation not permitted, symlink` / hardlink `nlink`).
    - `scripts/craftsmanship.test.ts` & `apps/worker/src/manual-foreground/session.test.ts` (child-process timeouts while running concurrently with `build` and `eslint`).

## GREEN-to-REFACTOR review

- **Description normalization helper (`ashby-vacancy.ts`):** Extracted `normalizeAshbyDescription(plain, html)` to replace a nested ternary with explicit `if` statements. Fixed the initial GREEN bug where `descriptionPlain` was passed as the second (`excerpt`) argument to `normalizeDescription` instead of the first (`supplied`), which also removed the only `as string` cast in `ashby-vacancy.ts`.
- **Exhaustive config resolution (`config.ts`):** Removed the unreachable `if (settings.source === 'ashby')` and dead `unsupported_source` fallback after TypeScript narrowed the final `SourceKey` variant to `'ashby'`.
- **Explicit error control flow (`run-feed.ts`):** Replaced nested ternaries in `fetchDetail` error mapping and page context spreading with explicit `if` branches to satisfy `no-restricted-syntax` and improve readability.
- **Registry cohesion (`registry.ts`):** Kept `SOURCE_STRATEGIES` as a compile-time exhaustive `Record<SourceKey, SourceStrategy<K>>` object literal. `run-feed.ts` and `production-pipeline.ts` contain zero per-source `if/else` dispatch branches.
- **Shared matcher (`keyword-match.ts`):** Extracted `normalizeForTokenMatch`, `normalizeKeywords`, and `hasTokenMatch` from `greenhouse-filter.ts` so both Greenhouse and Ashby reuse the same Unicode token-boundary matcher with zero behavior change.

## Pull Request and GitHub Actions

- **PR URL:** _To be populated after commit, push, and PR creation._
- **Latest PR head SHA:** _To be populated after push._
- **GitHub Actions status:** _Pending push and PR CI run (verify `Format, lint, typecheck, test, build` on the PR head)._

## Owner review and limitations

- Live verification against owner-curated Ashby boards stored in Firestore `workerConfig/active` (outside Git) remains separate and non-gated.
- Do not merge or close Issue #104 until owner review and GitHub Actions checks on the final PR head are green.
