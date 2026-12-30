# Implementation Engineer handoff — Issue #81 (Greenhouse Phase 1 Slice 1)

## Approved scope and Git references

- **Issue:** GitHub Issue #81 (`docs/greenhouse-phase1-slice1-issue-draft.md`)
- **Approved specifications:** [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved 2026-12-30) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved 2026-12-30)
- **Task branch:** `feat/issue-81-greenhouse-contracts`
- **Base branch:** `main` (`05aaf5bc2bb4aa2b1663052d9a9bf41ca171236e`)
- **Frozen test baseline commit SHA:** `07589c4f3f8b7b52d576a133d92470e63684a77d`
- **Test Engineer handoff:** [issue-81-test-engineer-handoff.md](issue-81-test-engineer-handoff.md)

## Protected test baseline integrity

All 5 protected test files remain byte-for-byte identical to commit `07589c4f3f8b7b52d576a133d92470e63684a77d`:

- `packages/core/src/ingestion/source-settings.test.ts` — unchanged (`git diff --exit-code` = 0)
- `packages/core/src/ingestion/observation.test.ts` — unchanged (`git diff --exit-code` = 0)
- `packages/core/src/worker-config.test.ts` — unchanged (`git diff --exit-code` = 0)
- `apps/worker/src/ingestion/config.test.ts` — unchanged (`git diff --exit-code` = 0)
- `packages/firestore/src/ingestion/repository.integration.test.ts` — unchanged (`git diff --exit-code` = 0)

## Production files changed

- **Core contracts (`packages/core`):**
  - `packages/core/src/ingestion/attempt.ts` — added `'greenhouse'` to `sourceKeySchema`.
  - `packages/core/src/ingestion/observation.ts` — validated Greenhouse composite `externalId` (`^[a-z0-9][a-z0-9_-]{0,63}:[1-9]\d{0,18}$`).
  - `packages/core/src/ingestion/source-settings.ts` — added `GREENHOUSE_REFERENCE_HOSTS`, `EXPECTED_RETENTION`, `'greenhouse_curated'` retention, `greenhouseBoardTokenSchema`, `greenhouseFiltersSchema`, `greenhouseBudgetsSchema` (`maxStatusAttempts: 0`), and the `greenhouse` branch in `sourceSettingsSchema`. Kept `export: z.literal('blocked')` and `ai: z.literal('blocked')` unchanged.
  - `packages/core/src/ingestion/run-contracts.ts` — extended `safePolicySchema` and `snapshotSchema` for `greenhouse`.
  - `packages/core/src/worker-config.ts` — added optional `sources.greenhouse` and included it in the at-least-one-enabled refinement.
- **Firestore compatibility (`packages/firestore`):**
  - `packages/firestore/src/ingestion/documents.ts` — added `'greenhouse'` to `SOURCES` and `MAX_RECORDS`; added `readControlSourceMap` so legacy two-source `ingestionControl` documents default `retainedCounts.greenhouse = 0` and `deletionGaps.greenhouse = false`.
  - `packages/firestore/src/ingestion/fence.ts` — initialized `greenhouse` in `initialControl`, `reconcileCounts`, and `acquireLease` read-cost calculation.
  - `packages/firestore/src/ingestion/run-repository.ts` — widened `requireSource` and `parseConclusion` to accept `SourceKey`.
  - `packages/firestore/src/ingestion/attempt-repository.ts` — rejected `phase: 'status'` for `'greenhouse'` across `reserveAttempt`, `checkAttemptAdmission`, and `commitAttemptReceipt` via `isStatusUnsupported`.
  - `packages/firestore/src/screening/source-ranking.ts` — minimal exhaustive typing (`Record<'jobicy' | 'himalayas' | 'greenhouse', ... | null>`) with `greenhouse: null` to satisfy strict `tsc` without adding Firestore reads or changing existing `3 + 3 * limit` read budgets.
- **Worker config & compile compatibility (`apps/worker`):**
  - `apps/worker/src/ingestion/config.ts` — widened `SourceConfigSnapshot`, added `'greenhouse'` to `EffectiveSourceSettings`, and resolved valid enabled Greenhouse settings to `fixture_ready`.
  - `apps/worker/src/ingestion/run-feed.ts` — widened `feedConclusion` to accept `SourceKey` and added an `unsupported_source` guard for `'greenhouse'` (Slice 2 implements the actual adapter).
  - `apps/worker/src/screening/private-report.ts` — added `greenhouse: 0` to `sourceCounts`.

## Acceptance criteria and invariants

- **AC-1** (`workerJobConfigSchema` accepts valid `greenhouse` config): **passed** (`packages/core/src/worker-config.test.ts` — 2/2 passed).
- **AC-2** (`sourceSettingsSchema` rejects invalid tokens, duplicates, non-official refs, inconsistent budgets): **passed** (`packages/core/src/ingestion/source-settings.test.ts` — 56/56 passed).
- **AC-3** (`sourceIdentitySchema` validates `boardToken:jobId` format): **passed** (`packages/core/src/ingestion/observation.test.ts` — 35/35 passed).
- **AC-4** (`resolveSourceSettings` resolves valid `greenhouse` to `fixture_ready` and blocks expired/missing/disabled/invalid): **passed** (`apps/worker/src/ingestion/config.test.ts` — 32/32 passed).
- **AC-5** (Legacy two-source `ingestionControl` defaults missing `greenhouse` keys and rejects `greenhouse` status attempts): **type-verified locally; runtime emulator test pending CI/host emulator** (Firestore Emulator was unreachable inside the offline sandbox: `Firestore connectivity check timed out after 5000 ms`).
- **TR-1** (`sourceSettingsSchema` accepts valid `greenhouse` settings and budgets): **passed**.
- **Invariants INV-1 through INV-5:** all preserved. Zero new dependencies, zero Firestore composite indexes, zero TTL policies, no `boards-api.eu.greenhouse.io`, no real company lists or personal data.

## GREEN-to-REFACTOR review (`code-simplifier`)

- Extracted `GREENHOUSE_REFERENCE_HOSTS` (`Set`) and `EXPECTED_RETENTION` lookup map in `packages/core/src/ingestion/source-settings.ts` for flat, readable validation without nested ternaries.
- Extracted `readControlSourceMap` in `packages/firestore/src/ingestion/documents.ts` to keep legacy two-source compatibility explicit while strictly rejecting unexpected keys or missing `jobicy`/`himalayas`.
- Extracted `isStatusUnsupported(source, phase)` in `packages/firestore/src/ingestion/attempt-repository.ts` to remove the three duplicated `(source === 'himalayas' || source === 'greenhouse') && phase === 'status'` checks.
- Kept `sourceSettingsSchema` union branches explicit (rather than abstracting a schema builder) to preserve clear Zod inference and readability.
- Used `greenhouse: null` in `packages/firestore/src/screening/source-ranking.ts` to keep the diff strictly minimal and preserve existing Firestore read budgets (`3 + 3 * limit`) until Slice 2/3 wires live Greenhouse ranking.

## Verification results

| Command                                                        | Result                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protected baseline `git diff --exit-code 07589c4f...`          | passed (exit 0, all 5 files unchanged)                                                                                                                                                                                                                     |
| `vitest run --project unit` on the 4 protected unit test files | passed (4 files, 125 tests)                                                                                                                                                                                                                                |
| `prettier --check` on all 13 changed files                     | passed                                                                                                                                                                                                                                                     |
| `eslint --max-warnings=0` on all 13 changed files              | passed (0 errors, 0 warnings)                                                                                                                                                                                                                              |
| `pnpm run lint:architecture`                                   | passed                                                                                                                                                                                                                                                     |
| `pnpm run lint:skills`                                         | passed                                                                                                                                                                                                                                                     |
| `pnpm run typecheck`                                           | passed (all 5 workspace packages)                                                                                                                                                                                                                          |
| `pnpm run build`                                               | passed (all 5 workspace packages, including Next.js production build)                                                                                                                                                                                      |
| `pnpm run test` (full unit suite)                              | 84/88 files passed (752/760 tests); 4 unrelated Windows sandbox/timeout failures (`EPERM: symlink` / `nlink === 1` in `private-report-publication*.test.ts`, `TestTimeoutError` in `craftsmanship.test.ts`, CLI subprocess assertion in `session.test.ts`) |
| `pnpm dev:infra && pnpm test:integration` (AC-5)               | not run in sandbox — Firestore Emulator unreachable inside offline sandbox; verify in GitHub Actions CI                                                                                                                                                    |
| Full `eslint --max-warnings=0 .`                               | OOM in sandbox at Node's default 2 GB heap limit (scoped ESLint on all 13 changed files passed with 0 errors/warnings; verify full lint in CI)                                                                                                             |

## Pre-commit code review (`full-code-review`)

- **Red Flags:** none.
- **Informative (non-blocking):** `packages/firestore/src/screening/source-ranking.ts` and `apps/worker/src/ingestion/run-feed.ts` were touched strictly for strict-TS exhaustiveness compatibility after widening `SourceKey`; full Greenhouse adapter and ranking integration belong to Slices 2 and 3.
- **Verdict:** Ready to commit.

## Known limitations / next steps for owner

- Verify GitHub Actions CI on the PR head (including full ESLint, full unit suite, and Firestore Emulator integration tests for AC-5).
- Leave Slice 2 (Greenhouse HTTP adapter, `run-feed.ts`, `production-pipeline.ts`) and Slice 3 (`deduplication.ts`) for separate Issues/PRs.
