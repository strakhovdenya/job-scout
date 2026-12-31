# Test Engineer handoff — Issue #100 (Ashby Source Slice 1)

## Approved scope and Git references

- **Issue:** [#100 — Ashby Source Slice 1: Core contracts and Firestore compatibility](https://github.com/strakhovdenya/job-scout/issues/100)
- **Approved PRD & Technical Plan:** [ashby-source-prd.md](ashby-source-prd.md) (Revision 1, approved 2026-12-31) and [ashby-source-technical-plan.md](ashby-source-technical-plan.md) (Revision 1, approved 2026-12-31); Issue draft: [ashby-source-slice1-issue-draft.md](ashby-source-slice1-issue-draft.md)
- **Base branch & SHA:** `origin/main` at `6dc416cabda5ae3fcef869bcff073403dde200b8`
- **Task branch:** `feat/ashby-source-slice1`
- **Published frozen test commit SHA:** `1c224bec06fb9f4ad3751ed7d3d95bcaba8cfc0b` (`test: define Ashby Slice 1 core and Firestore contracts`)

## Protected files

- `packages/core/src/ingestion/source-settings.test.ts`
- `packages/core/src/worker-config.test.ts`
- `packages/core/src/ingestion/observation.test.ts`
- `packages/firestore/src/ingestion/repository.integration.test.ts`

No nonfunctional production scaffolding was added.

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                                                       | Command                                                                                                                                                            | Expected RED                                                                 | Observed result and reason                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `packages/core/src/ingestion/source-settings.test.ts` — `"validates Ashby source settings, policy, board names, and 8 MiB body budget"`                                       | `pnpm exec vitest run packages/core/src/ingestion/source-settings.test.ts packages/core/src/worker-config.test.ts packages/core/src/ingestion/observation.test.ts` | Behavioral RED: `sourcePolicySchema`/`sourceSettingsSchema` reject `'ashby'` | **Behavioral RED:** `ZodError: invalid_value` on `source` (expected `"jobicy"\|"himalayas"\|"greenhouse"`) and `retention` (`"ashby_curated"`). |
| AC-2      | `packages/core/src/worker-config.test.ts` — `"accepts ashby worker source configuration alone or alongside existing sources"`                                                 | Same Vitest command above                                                                                                                                          | Behavioral RED: `workerJobConfigSchema` rejects `sources.ashby`              | **Behavioral RED:** `AssertionError: expected false to be true` at `worker-config.test.ts:709`.                                                 |
| TR-1      | `packages/core/src/ingestion/observation.test.ts` — `"validates ashby externalId format in vacancy observations"`                                                             | Same Vitest command above                                                                                                                                          | Behavioral RED: `sourceIdentitySchema` rejects `'ashby'`                     | **Behavioral RED:** `ZodError: invalid_value` on `source` (expected `"jobicy"\|"himalayas"\|"greenhouse"`).                                     |
| AC-3      | `packages/firestore/src/ingestion/repository.integration.test.ts` — `"supports ashby feed ingestion, rejects ashby status phase, and defaults missing legacy control fields"` | `pnpm --filter @job-scout/firestore typecheck` (Firestore Emulator not started in this offline test-authoring pass)                                                | Missing-contract type RED until `'ashby'` is added to `SourceKey`            | **Missing-contract type RED:** 5 `tsc` errors (`Type '"ashby"' is not assignable to type '"jobicy" \| "himalayas" \| "greenhouse"'`).           |

### Unrelated regression checks

- **Existing tests in touched core files:** 97 passed, 3 failed (only the 3 new Ashby tests failed).
- **Unrelated worker regression tests:** `pnpm exec vitest run apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/screening/deduplication.test.ts` → **14 passed (2 files, 0 failed)**.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react` and `code-simplifier` before freezing:

- **Scenario names & traceability:** Each test name matches Issue #100's `Verify:` lines verbatim (`AC-1`, `AC-2`, `AC-3`, `TR-1`).
- **Visible inputs & expectation precision:** Happy-path schemas assert exact `toStrictEqual({ success: true, data })`; negative and boundary loops include explicit case labels (`officialHost`, `invalidBoard`, `invalidBudgetChange`, `invalidExternalId`) covering path-traversal (`..`, `/`, `\`), duplicate boards, 8 MiB vs 8 MiB + 1 byte boundary, non-official references, wrong retention, expired policy windows, and mismatched `recordId`.
- **Determinism & hygiene:** 100% deterministic, offline, synthetic (`acme-cloud`, `Acme.IO`, `org_1`), zero real company board lists or personal data.
- **Fixture & helper simplicity:** Reused existing local fixtures (`validWorkerJobConfig`, `observation`, `openRepository`) without introducing new helper modules or abstractions.
- **Lint & formatting evidence:**
  - `pnpm exec prettier --check packages/core/src/ingestion/source-settings.test.ts packages/core/src/worker-config.test.ts packages/core/src/ingestion/observation.test.ts packages/firestore/src/ingestion/repository.integration.test.ts` → **passed (`All matched files use Prettier code style!`)**.
  - `pnpm exec eslint packages/core/src/ingestion/source-settings.test.ts packages/core/src/worker-config.test.ts packages/core/src/ingestion/observation.test.ts packages/firestore/src/ingestion/repository.integration.test.ts` → **passed (exit 0, 0 errors/warnings)**.

## Owner review and readiness

- **Status:** Ready for owner handoff review and a fresh **Implementation Engineer** conversation on branch `feat/ashby-source-slice1` (frozen test baseline `1c224bec06fb9f4ad3751ed7d3d95bcaba8cfc0b`).
- **Note for Implementation Engineer:** Run `pnpm test:integration` against the local Firestore Emulator (`pnpm dev:infra`) to verify AC-3 end-to-end once `'ashby'` is implemented in `packages/core` and `packages/firestore`.
- **Next step:** Owner reviews this handoff and starts a fresh Implementation Engineer conversation for Issue #100 (do not implement in this Test Engineer conversation).
