# Test Engineer handoff — Issue #110

## Approved scope and Git references

- **Issue:** [#110](https://github.com/strakhovdenya/job-scout/issues/110) — _Scale `acquireLease` count reconciliation with Firestore `count()` aggregations and unify command resource limits_
- **Approved Issue draft SHA-256 (`docs/firestore-lease-reconcile-issue-draft.md`):** `6A82598A6014A36253FE38B74B6997319D152F9332B524FE43A1D0A8CC6085AD`
- **Technical plan:** `docs/firestore-lease-reconcile-technical-plan.md`
- **Owner approval reference:** Owner-approved Issue #110 and session authorization for Test Engineer role.
- **Base branch and full base commit SHA:** `main` at `7e779c98e3556e0738e0146e8ef9b91b7cbf1574`
- **Task branch:** `feat/issue-110-firestore-lease-count`
- **Published full frozen test commit SHA:** `075422c6f9cd61c0519c5b8e6e1708608753c12e`

## Protected files

- `packages/firestore/src/ingestion/command-resources.test.ts`
- `packages/firestore/src/ingestion/repository.integration.test.ts`

No nonfunctional production scaffolding was added; the frozen test commit is strictly test-only.

## Emulator compatibility gate

Verified against the repository's pinned Firestore Emulator (`compose.yaml` -> `job-scout-firestore-emulator-1`, `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`, project `demo-job-scout-test`) using `@google-cloud/firestore` `transaction.get(query.count())`:

- Empty collection: `{ total: 0, filtered: 0 }`
- Populated collection (2 `jobicy`, 1 `lever`, 1 missing-`source` orphan): `{ total: 4, jobicy: 2, lever: 1, ashby: 0 }`

Transactional `count()` aggregations are supported cleanly by the local emulator for both collection-wide and `where('source', '==', source)` queries.

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                                                                      | Command                                                                                                      | Expected RED                                                                                                                                                    | Observed result and reason                                                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `packages/firestore/src/ingestion/command-resources.test.ts` — `"exports unified command limits and keeps fixtureCommand aligned with production caps"`                      | `pnpm exec vitest run --project unit packages/firestore/src/ingestion/command-resources.test.ts`             | Missing contract exports (`INGESTION_COMMAND_LIMIT`, `INGESTION_FINALIZATION_RESERVE`) and drifted `32_000` / `31_936` caps                                     | **RED (missing contract):** `AssertionError: expected undefined to deeply equal { reads: 25000, writes: 6000, deletes: 3000 }`. Also verified via `pnpm run typecheck`: TS2305 for `INGESTION_COMMAND_LIMIT` and `INGESTION_FINALIZATION_RESERVE` only. |
| AC-2      | `packages/firestore/src/ingestion/repository.integration.test.ts` — `"reconciles retained counts with bounded count aggregations and low read reservations on acquireLease"` | `pnpm exec vitest run --project integration packages/firestore/src/ingestion/repository.integration.test.ts` | Reservation `28_014 >= 100` and full-scan read charge `31` (`> 25` vacancies) instead of `12`                                                                   | **RED (behavioral):** `AssertionError: expected 28014 to be less than 100` after `acquireLease` succeeded on 25 seeded vacancies (`15 jobicy`, `10 lever`).                                                                                             |
| AC-3      | `packages/firestore/src/ingestion/repository.integration.test.ts` — `"refuses acquireLease with unusable_record when vacancy count drifts from retained counters"`           | `pnpm exec vitest run --project integration packages/firestore/src/ingestion/repository.integration.test.ts` | Invariant-preservation regression guard (passes on existing full-scan `reconcileCounts`; must stay green after `count()` migration)                             | **PASS (invariant guard):** Refused all three drift cases (`control.retainedCounts`, `sourceState.retainedCount`, and both counters drifting from actual collection count) with `{ ok: false, reason: 'unusable_record' }`.                             |
| AC-4      | `packages/firestore/src/ingestion/repository.integration.test.ts` — `"refuses acquireLease with unusable_record when a vacancy has an unknown or missing source"`            | `pnpm exec vitest run --project integration packages/firestore/src/ingestion/repository.integration.test.ts` | Invariant-preservation regression guard (passes on existing `validateProjectedIdentity`; guards INV-2 requiring total `count()` alongside per-source `count()`) | **PASS (invariant guard):** Refused both unknown-`source` and missing-`source` orphan vacancy documents with `{ ok: false, reason: 'unusable_record' }`.                                                                                                |
| TR-1      | `packages/firestore/src/ingestion/repository.integration.test.ts` — `"charges transactional count aggregations accurately across retries during acquireLease"`               | `pnpm exec vitest run --project integration packages/firestore/src/ingestion/repository.integration.test.ts` | Reservation `28_014 >= 100` and retry full-scan read charge `52` instead of `24` (`2 * 12`)                                                                     | **RED (behavioral):** `AssertionError: expected 28014 to be less than 100` after `acquireLease` succeeded across 2 callback entries (`abort_callback`).                                                                                                 |
| AC-5      | Documentation alignment in `docs/m2-job-ingestion-technical-plan.md`                                                                                                         | Verified in Implementation Engineer session                                                                  | N/A (doc criterion)                                                                                                                                             | Out of Test Engineer scope; to be updated during implementation.                                                                                                                                                                                        |

### Unrelated regression evidence

- `pnpm exec vitest run --project unit packages/firestore`: **25 passed, 1 failed (26 total across 7 files)** — only the new AC-1 test failed; all 25 existing `packages/firestore` unit tests passed.
- `pnpm exec vitest run --project integration packages/firestore/src/ingestion/repository.integration.test.ts`: **45 passed, 2 failed (47 total)** — all 43 existing integration tests (including lease takeover, fault injection, legacy control migration, Lever/Ashby/Greenhouse) plus AC-3 and AC-4 passed; only the new AC-2 and TR-1 tests failed with behavioral RED.
- `pnpm run lint:architecture`: **passed** (`Architecture boundaries passed.`).
- `pnpm run typecheck`: **failed only on the two expected missing-contract TS2305 errors** in `packages/firestore/src/ingestion/command-resources.test.ts` (`INGESTION_COMMAND_LIMIT`, `INGESTION_FINALIZATION_RESERVE`); `packages/core`, `packages/agent`, and `repository.integration.test.ts` had zero type errors.

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, `docs/engineering-standards.md`, and pre-commit `full-code-review` (`code-review` + `ai-code-review`):

- **Scenario names and visible inputs:** All 5 test titles match the exact `Verify:` strings in Issue #110. Vacancy counts, drift mutations, orphan documents, and fault triggers (`abort_callback`) are declared inline in each scenario.
- **Expectation precision:** AC-1 asserts exact frozen limit constants, derived `PASS_WORK_LIMIT` (`24_936 / 5_984 / 3_000`), and `+1` boundary rejection on both `createIngestionCommand(10_000, true)` and `fixtureCommand()`. AC-2 and TR-1 assert `< 100` read reservation, zero residual `reserved` counters after release, and exact `O(S)` read charges (`12` single attempt, `24` across 2 attempts). AC-3 and AC-4 assert exact `{ ok: false, reason: 'unusable_record' }` outcomes across all drift and orphan variants.
- **Determinism and helper complexity (KISS/YAGNI):** Zero wall-clock or network dependencies; deterministic `hashFixture` IDs and `sourceIdentitySchema`-compliant `fixtureExternalId` helper. Retained two small file-local helpers (`fixtureExternalId`, `seedConsistentIngestionState`) shared by all 4 new integration tests; rejected extracting a new shared fixture module (YAGNI — single test file caller).
- **Formatting and linting:**
  - `pnpm exec prettier --check packages/firestore/src/ingestion/command-resources.test.ts packages/firestore/src/ingestion/repository.integration.test.ts` — **passed**.
  - `pnpm exec eslint --max-warnings=0 packages/firestore/src/ingestion/command-resources.test.ts packages/firestore/src/ingestion/repository.integration.test.ts` — **passed** (0 errors, 0 warnings).
- **Pre-commit `full-code-review` verdict:** `Ready to commit` (0 Red Flags).

## Owner review and readiness

- **Status:** Ready for owner handoff review and Session 2 (Implementation Engineer) in a fresh conversation.
- **Known limitations:** The local Firestore Emulator does not enforce production Firestore composite indexes, IAM, or billing quotas; however, Issue #110 uses only single-field (`source`) and collection (`__name__`) indexes, so no composite indexes are required. Untracked planning drafts (`docs/firestore-lease-reconcile-issue-draft.md`, `docs/firestore-lease-reconcile-technical-plan.md`) were left untouched in the working tree.
- **Baseline verification:** See [docs/test-baseline.md](test-baseline.md). Protected paths at `075422c6f9cd61c0519c5b8e6e1708608753c12e` must remain byte-for-byte unchanged during implementation.
