# Test Engineer handoff — Issue #82 (Greenhouse Phase 1 Slice 2)

## Approved scope and Git references

- **Issue:** GitHub Issue #82 (`docs/greenhouse-phase1-slice2-issue-draft.md`), SHA-256: `A61C7DA7C5432A373EE114AA385DA11405572C991B0BB4EDCD74B5F7B3732172`
- **Approved specifications:** [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved by owner, 2026-12-30) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved by owner, 2026-12-30, Phase 2)
- **Base branch:** `main`
- **Full base commit SHA:** `2ceaffdb0929e8fa5e793aaf3f184ec09c0bde47`
- **Task branch:** `feat/issue-82-greenhouse-adapter`
- **Published frozen test baseline commit SHA:** `aac7fabf08764a573c78c032a55e901a85dad5f7`

## Protected files

Each path below is part of the frozen test baseline at commit `aac7fabf08764a573c78c032a55e901a85dad5f7` (zero production files modified; zero nonfunctional scaffolding added):

- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- `apps/worker/src/ingestion/test-fixtures/greenhouse-feed/settings.ts`
- `apps/worker/src/production-pipeline.test.ts`

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                            | Command                                                                                                                                         | Expected RED                                                                                                                         | Observed result and reason                                                                                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"decodes HTML-escaped descriptions and quarantines malformed job items"`            | `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` | Missing-contract import (`./greenhouse.ts` does not exist yet)                                                                       | **FAILED (Missing-contract import):** `Error: Cannot find module './greenhouse.ts' imported from .../greenhouse-feed.test.ts` (`TS2307`).                                                                |
| AC-2      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"normalizes Greenhouse job fields without fabricating eligibility or contacts"`     | Same command as AC-1                                                                                                                            | Missing-contract import (`./greenhouse.ts` does not exist yet)                                                                       | **FAILED (Missing-contract import):** Blocked at module load by missing `./greenhouse.ts` (`TS2307`).                                                                                                    |
| AC-3      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"applies optional conservative department filter while keeping empty departments"`  | Same command as AC-1                                                                                                                            | Missing-contract import (`./greenhouse.ts` does not exist yet)                                                                       | **FAILED (Missing-contract import):** Blocked at module load by missing `./greenhouse.ts` (`TS2307`).                                                                                                    |
| AC-4      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"isolates single-board 404/5xx failures and fails source when zero boards succeed"` | Same command as AC-1                                                                                                                            | Missing-contract import (`./greenhouse.ts`); `run-feed.ts` also returns `unsupported_source` for `greenhouse`                        | **FAILED (Missing-contract import):** Blocked at module load by missing `./greenhouse.ts` (`TS2307`). Once implemented, `run-feed.ts` must also replace the `unsupported_source` guard for `greenhouse`. |
| AC-5      | `apps/worker/src/production-pipeline.test.ts` — `"enforces Greenhouse SSRF allowlist and ingests enabled Greenhouse boards offline"`               | Same command as AC-1                                                                                                                            | Missing-contract export (`isAllowedTarget` not exported from `./production-pipeline.ts`) + `'greenhouse'` absent from `SOURCE_ORDER` | **FAILED (Missing-contract export):** `TypeError: isAllowedTarget is not a function` at line 536 (`TS2305: Module '"./production-pipeline.ts"' has no exported member 'isAllowedTarget'`).               |
| TR-1      | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` — `"treats empty valid board as healthy and advances to next board"`                   | Same command as AC-1                                                                                                                            | Missing-contract import (`./greenhouse.ts`) + `run-feed.ts` `unsupported_source` guard                                               | **FAILED (Missing-contract import):** Blocked at module load by missing `./greenhouse.ts` (`TS2307`).                                                                                                    |

### Combined new-test and typecheck summary

- `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts`
  - **Result:** 2 test files failed (`greenhouse-feed.test.ts` suite load failure on missing `./greenhouse.ts`; `production-pipeline.test.ts` 1 failed | 3 passed — all 3 existing Issue #75 tests passed, new Issue #82 AC-5 test failed on missing `isAllowedTarget`).
- `pnpm.cmd --filter @job-scout/worker typecheck`
  - **Result:** Confirmed zero accidental type bugs in the frozen tests — only the 2 expected missing-contract errors (`TS2307` on `./greenhouse.ts`, `TS2305` on `isAllowedTarget`) plus 1 cascaded implicit `any` on `filtered.items.map((item) => ...)` in `greenhouse-feed.test.ts:463`.

### Unrelated regression evidence

- `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/himalayas-feed.test.ts apps/worker/src/ingestion/sources/jobicy-feed.test.ts apps/worker/src/ingestion/run.test.ts apps/worker/src/ingestion/config.test.ts`
  - **Result:** 4 passed (4 files), **91 passed (91 tests)**.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, `typescript-engineering`, and `job-source-integration` guidance before freezing:

- **Scenario names:** All 6 test names match the exact `Verify:` strings in `docs/greenhouse-phase1-slice2-issue-draft.md` verbatim.
- **Visible inputs & synthetic fixtures:** All fixtures use strictly synthetic board tokens (`acmecloud`, `example-platform`, `migrated-board`, `flaky-board`, `empty-board`, `unconfigured-board`), synthetic company names (`Acme Cloud GmbH`, `Example Platform Inc`), and `.example` domains (`insecure.example`, `evil.example`). Zero real company lists, real board tokens, real vacancy payloads, or personal data.
- **Expectation precision:** Asserts exact normalized identity (`boardToken:jobId` + `deriveRecordId`), HTML-escaped description decoding and `<script>` stripping, `employer_ats` destination, `null` emails, `postingLanguage` vs unknown `requiredLanguages` and `contractualEligibility`, fail-open department filtering, sequential `>= 1000ms` spacing, `maxRecords` cap, per-board 404/503 isolation, zero-healthy-boards failure, empty valid board advancement, and strict SSRF + 302 redirect blocking.
- **Determinism:** 100% offline with injected fake clock/sleep/HTTP transport and local loopback TLS mock server.
- **Complexity & helper disposition:**
  - _Shared minimal fixture module:_ Added `apps/worker/src/ingestion/test-fixtures/greenhouse-feed/settings.ts` (mirroring `himalayas-feed/settings.ts`) so `greenhouse-feed.test.ts` and `production-pipeline.test.ts` share valid synthetic settings and policy without duplication.
  - _Local harness retained:_ Kept `createFeedHarness` local to `greenhouse-feed.test.ts` rather than introducing generic cross-source test harness infrastructure (KISS/YAGNI).
  - _Fixed before freeze:_ Caught and corrected `AttemptInput` (`authorizeAndStart` + `attemptId`) and `DispatchResponse` (`retryAfter`, `contentType`, `contentEncoding`, `contentLength`, `body.read/isExhausted/close`) shapes via strict TypeScript typecheck before freezing.
  - _Zero bypasses:_ No `any`, `!`, `@ts-ignore`, `@ts-expect-error`, or `eslint-disable`.
- **Formatting & lint evidence:**
  - `pnpm.cmd exec prettier --check apps/worker/src/ingestion/test-fixtures/greenhouse-feed/settings.ts apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts` → **All matched files use Prettier code style!** (exit code 0).
  - `pnpm.cmd exec eslint --max-warnings=0 apps/worker/src/ingestion/test-fixtures/greenhouse-feed/settings.ts` → **0 errors, 0 warnings** (exit code 0). (`greenhouse-feed.test.ts` and `production-pipeline.test.ts` report only cascaded `@typescript-eslint/no-unsafe-*` errors from the two missing target exports `./greenhouse.ts` and `isAllowedTarget`.)
  - Full Code Review (`code-review` + `ai-code-review`) completed before commit: **0 Red Flags**, verdict **Ready to commit**.

## Owner review and readiness

- **Status:** **Ready for owner handoff review** and fresh Implementation Engineer session.
- **Implementation notes:**
  - Export `isAllowedTarget(settings, target)` from `apps/worker/src/production-pipeline.ts` and reuse it inside `createDefaultProductionSeams` so the SSRF guard is directly verified by AC-5 without live Firestore.
  - Ensure `greenhouse-vacancy.ts` decodes one level of Greenhouse's HTML-escaped `content` entities before calling `normalizeDescription`, and ensure `run-feed.ts` isolates single-board `404`, `5xx`, `invalid_envelope`, `body_limit`, and `timeout` errors per INV-5 (supplementary tests for `invalid_envelope`/`body_limit`/`timeout` may be added in a separate test file without modifying the frozen baseline).
- **Reminder:** Preserve all 3 protected files byte-for-byte at commit `aac7fabf08764a573c78c032a55e901a85dad5f7` during implementation. See [Git verification](test-baseline.md).
