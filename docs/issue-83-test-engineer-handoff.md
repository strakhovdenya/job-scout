# Test Engineer handoff — Issue #83 (Greenhouse Phase 1 Slice 3)

## Approved scope and Git references

- **Issue:** GitHub Issue #83 (`docs/greenhouse-phase1-slice3-issue-draft.md`), SHA-256: `B73390E25F38F3E94C28F7ECCAFDA80EAC42307F6E0CA70A28572F8B2FFFD0B8`
- **Approved specifications:** [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved by owner, 2026-12-30, `FR-7`, `AC-7`, `AC-8`) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved by owner, 2026-12-30, Phase 3)
- **Base branch:** `main`
- **Full base commit SHA:** `38e6c9c42edf6c9c6fdd51fc0fa5011b4f3324a7`
- **Task branch:** `feat/issue-83-greenhouse-dedup-docs`
- **Published frozen test baseline commit SHA:** `974a893601010d468813e4767d2751f81d0906b9`

## Protected files

Each path below is part of the frozen test baseline at commit `974a893601010d468813e4767d2751f81d0906b9` (zero production files modified; zero nonfunctional scaffolding added):

- `apps/worker/src/screening/deduplication.test.ts`

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                           | Command                                                                                   | Expected RED                                                                                                           | Observed result and reason                                                                                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1      | `apps/worker/src/screening/deduplication.test.ts` — `"prefers employer_ats Greenhouse record over aggregator repost and preserves alsoSeenOn"`    | `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/deduplication.test.ts` | Behavioral RED: `qualityScore` ranks only by `locationScore * 1_000_000 + descriptionLength`, so aggregator wins       | **FAILED (Behavioral RED):** `AssertionError: expected 'himalayas' to be 'greenhouse' // Object.is equality` at `deduplication.test.ts:237`.                                                                                                                       |
| TR-1      | `apps/worker/src/screening/deduplication.test.ts` — `"does not let missing-description employer_ats override full-description aggregator record"` | Same command as AC-1                                                                      | Baseline invariant guard (`INV-2`): passes against current `main`; guards against ungated `employer_ats` bonus in impl | **PASSED (Invariant guard):** Currently passes (`descriptionLength = 0` loses to full description at equal location tier); protects against an `employer_ats` bonus that forgets to require a non-missing description in both input orders (`himalayas`/`jobicy`). |

Note on `AC-2` (documentation sync for `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`) and `DOD-1` (CI check): documentation updates are verified during the Implementation Engineer session and diff review (`INV-3`: zero real company lists or personal data in Git).

### Combined new-test and typecheck summary

- `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/deduplication.test.ts`
  - **Result:** 1 test file failed — **1 failed | 3 passed (4 tests)**. Both pre-existing tests and TR-1 passed; AC-1 failed with behavioral RED (`expected 'himalayas' to be 'greenhouse'`).
- `pnpm.cmd --filter @job-scout/worker typecheck`
  - **Result:** **0 errors** (exit code 0).

### Unrelated regression evidence

- `pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts`
  - **Result:** 2 passed (2 files), **9 passed (9 tests)**.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, and `typescript-engineering` guidance before freezing:

- **Scenario names:** Both new test names match the exact `Verify:` strings in `docs/greenhouse-phase1-slice3-issue-draft.md` verbatim.
- **Visible inputs & synthetic fixtures:** All test data is 100% synthetic (`acmecloud:10042`, `acmecloud:10043`, `Acme Cloud`, `boards.greenhouse.io/acmecloud/jobs/...`). Zero real company board lists, real vacancy payloads, or personal data (`INV-3`).
- **Expectation precision:** Verifies `items.length`, `removedCount`, winning `source`, winning `recordId`, `application.destination.kind`, winner's `alsoSeenOn` entries, and loser's absence from `alsoSeenOn` in both input orders for `himalayas` and `jobicy`, plus transitive 3-source `alsoSeenOn` preservation (`['himalayas', 'jobicy']`).
- **Determinism:** 100% pure in-memory unit tests with zero clock, network, or filesystem I/O.
- **Complexity & helper disposition:**
  - _Local helpers retained:_ Split source-specific defaults (`defaultUrlForSource`, `defaultOriginForSource`, `defaultAvailabilityForSource`) locally inside `deduplication.test.ts` and extended `makeVacancy` with optional `description: string | null` and `destinationKind`. Preserved exact default behavior for the two existing tests without introducing shared test infrastructure (KISS/YAGNI).
  - _Zero bypasses:_ No `any`, `!`, `@ts-ignore`, `@ts-expect-error`, or `eslint-disable`.
- **Formatting, lint, and review evidence:**
  - `pnpm.cmd exec prettier --check apps/worker/src/screening/deduplication.test.ts` → **All matched files use Prettier code style!** (exit code 0).
  - `pnpm.cmd exec eslint --max-warnings=0 apps/worker/src/screening/deduplication.test.ts` → **0 errors, 0 warnings** (exit code 0).
  - Full Code Review (`code-review` + `ai-code-review`) completed before commit: **0 Red Flags**, verdict **Ready to commit**.

## Owner review and readiness

- **Status:** **Ready for owner handoff review** and fresh Implementation Engineer session.
- **Implementation notes:**
  - In `apps/worker/src/screening/deduplication.ts`, gate the `employer_ats` preference/bonus on the presence of a non-missing description (`vacancy.content.description.coverage !== 'missing'` / `descriptionLength > 0`) so a missing-description `employer_ats` record never overrides a full-description aggregator record (`INV-2` / `TR-1`).
  - Keep `docs/architecture.md`, `docs/local-development.md`, and `docs/roadmap.md` strictly synthetic with zero real company board lists or personal data (`AC-2` / `INV-3`).
- **Reminder:** Preserve `apps/worker/src/screening/deduplication.test.ts` byte-for-byte at commit `974a893601010d468813e4767d2751f81d0906b9` during implementation. See [Git verification](test-baseline.md).
