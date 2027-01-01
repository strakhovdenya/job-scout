# Test Engineer handoff: Centralized Cross-Source Prefilter & Diagnostic Title Corpus

## Approved scope and Git references

- **Approved specification:**
  - PRD: [docs/centralized-prefilter-prd.md](centralized-prefilter-prd.md) (Approved owner, 2027-01-01)
  - Technical Plan: [docs/centralized-prefilter-technical-plan.md](centralized-prefilter-technical-plan.md) (Approved owner, 2027-01-01)
  - Issue draft: [docs/centralized-prefilter-issue-draft.md](centralized-prefilter-issue-draft.md) (Approved owner, 2027-01-01; validated via `pnpm lint:issue`)
- **Base branch and commit SHA:** `main` @ `70a97577143c77fcd2510bb2181355086b925192`
- **Task branch:** `feat/centralized-prefilter`
- **Frozen test baseline commit SHA:** `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`

## Protected files

- `packages/core/src/worker-config.test.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `apps/worker/src/screening/prefilter.test.ts`
- `apps/worker/src/screening/title-filter-corpus.fixture.json`
- `apps/worker/src/screening/title-filter-corpus.test.ts`
- `apps/worker/src/ingestion/sources/himalayas-feed.test.ts`
- `apps/worker/src/ingestion/sources/jobicy-feed.test.ts`
- `apps/worker/src/production-pipeline.test.ts`

No nonfunctional production scaffolding was added.

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                                               | Command                                                                         | Expected RED                                                                                                                                 | Observed result and reason                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| AC-1      | `packages/core/src/worker-config.test.ts` — `"validates expanded centralized prefilter bounds and optional seniority and department fields"`                          | `pnpm exec vitest run packages/core/src/worker-config.test.ts`                  | Behavioral RED: `128` includes / `300` excludes and new optional fields rejected by current `64`/`100` strict schema                         | Behavioral RED: `expected false to be true` at line 665 (1 failed, 5 passed)        |
| TR-2      | `packages/core/src/ingestion/source-settings.test.ts` — `"validates raised title keyword caps on greenhouse and ashby filters"`                                       | `pnpm exec vitest run packages/core/src/ingestion/source-settings.test.ts`      | Behavioral RED: `128` includes / `300` excludes rejected by current `64`/`100` schemas                                                       | Behavioral RED: `expected false to be true` at line 802 (1 failed, 59 passed)       |
| AC-2      | `apps/worker/src/screening/prefilter.test.ts` — `"evaluates centralized title, location, department, and seniority rules with fail-open semantics and diagnostics"`   | `pnpm exec vitest run apps/worker/src/screening/prefilter.test.ts`              | Missing-contract RED: `../ingestion/sources/candidate-filter.ts` does not exist yet                                                          | Missing-module RED: `Cannot find module '../ingestion/sources/candidate-filter.ts'` |
| AC-3      | `apps/worker/src/ingestion/sources/himalayas-feed.test.ts` — `"applies centralized prefilter before normalization while preserving over_delivery and pagination"`     | `pnpm exec vitest run apps/worker/src/ingestion/sources/himalayas-feed.test.ts` | Behavioral RED: `readHimalayasPage` ignores `prefilter` and returns all `6` raw items                                                        | Behavioral RED: `expected 6 to be 2` at line 269                                    |
| TR-1      | `apps/worker/src/ingestion/sources/jobicy-feed.test.ts` — `"applies centralized prefilter before normalization while preserving over_delivery and cursor pagination"` | `pnpm exec vitest run apps/worker/src/ingestion/sources/jobicy-feed.test.ts`    | Behavioral RED: `jobicyFeedAdapter.readPage` ignores `prefilter` and returns all `4` raw items                                               | Behavioral RED: `expected 4 to be 1` at line 591                                    |
| AC-4      | `apps/worker/src/production-pipeline.test.ts` — `"propagates centralized prefilter across all four sources before ingestion"`                                         | `pnpm exec vitest run apps/worker/src/production-pipeline.test.ts`              | Behavioral RED: `workerJobConfigSchema` rejects new prefilter fields / `registry.ts` does not attach `prefilter` to `jobicy` and `himalayas` | Behavioral RED: `expected 1 to be +0` (`exitCode`) at line 1719                     |
| AC-5      | `apps/worker/src/screening/title-filter-corpus.test.ts` — `"classifies all approved anonymized titles and produces structured diagnostics on regression"`             | `pnpm exec vitest run apps/worker/src/screening/title-filter-corpus.test.ts`    | Missing-contract RED: `../ingestion/sources/candidate-filter.ts` does not exist yet                                                          | Missing-module RED: `Cannot find module '../ingestion/sources/candidate-filter.ts'` |

### Unrelated regression evidence

- Command: `pnpm exec vitest run apps/worker/src/ingestion/sources/ashby-feed.test.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- Result: **2 passed (2 test files), 13 passed (13 tests)**.
- Command: `pnpm lint:architecture`
- Result: Reported only the 2 expected unresolved imports for `../ingestion/sources/candidate-filter.ts` in `prefilter.test.ts` and `title-filter-corpus.test.ts`; zero architecture boundary violations.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react` and `code-simplifier` before freezing:

- **Scenario names & traceability:** Every test name matches the exact `Verify:` string in `docs/centralized-prefilter-issue-draft.md`.
- **Determinism & visible inputs:** All tests are 100% offline, deterministic, and self-contained with explicit visible inputs and strict expectations (`toStrictEqual`, `toBe`, `toContain`).
- **Fixture privacy & cohesion:** `title-filter-corpus.fixture.json` contains strictly `411` `keep` and `817` `drop` anonymized job title strings (verified disjoint), with zero company names, URLs, descriptions, or personal data.
- **Complexity disposition:** Kept `evaluateTitleCorpus` and `formatCorpusDiagnosticReport` colocated in `title-filter-corpus.test.ts` rather than creating a separate production helper module (YAGNI); updated pre-existing `64`/`100` overflow assertions in `worker-config.test.ts` and `source-settings.test.ts` to `129`/`301` so the frozen baseline stays internally consistent once caps are raised.
- **Formatting evidence:** `pnpm exec prettier --write` ran cleanly across all modified/created test and documentation files with zero remaining diffs.

## Owner review and readiness

- **Status:** Ready for owner handoff review and fresh **Implementation Engineer** session on branch `feat/centralized-prefilter`.
- **Next step:** Start a fresh conversation with the Implementation Engineer skill against branch `feat/centralized-prefilter` (frozen baseline `7395588a396365f3c1566f3d5b9d6193fd0ca7b3`) without modifying any protected test or fixture files.
