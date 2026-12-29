# Test Engineer handoff — Issue #77

## Approved scope and Git references

- **Issue:** [#77 — M4 Slice A: read-only Job Inbox, latest worker run summary and vacancy details](https://github.com/strakhovdenya/job-scout/issues/77) (updated `2026-12-29T10:54:06Z`).
- **Approved PRD:** `docs/m4-job-inbox-prd.md` (owner-approved `2026-12-29`, preserved and committed on the task branch).
- **Base branch and full SHA:** `main` @ `fa416f35c3f083c7e33f3fadef4a6c91b46a128a`
- **Task branch:** `test/77-m4-readonly-job-inbox`
- **Frozen test baseline commit SHA:** `61848e66227da1b4c69984c8de623365a8f16403`

## Protected files

- `packages/firestore/src/inbox-store.test.ts`
- `apps/web/src/components/job-inbox.test.tsx`

No production modules or nonfunctional contract scaffolding were created or modified in Session 1.

## Planned public contracts exercised by frozen tests

- `@job-scout/core` (`packages/core/src/inbox.ts`, re-exported from `packages/core/src/index.ts`):
  - Zod-validated `InboxVacancyItem` and `InboxSnapshot` types (`verdict`: `'worth_exploring' | 'maybe' | 'skip'`, `remoteFromGermany`: `'allowed' | 'not_allowed' | 'unknown'`, `employerLocation: string | null`, `statedLanguages: string | null`, `modelInterpretation: string`, `blockers: readonly string[]`, `uncertainties: readonly string[]`, `sourceQuotes: readonly string[]`, `externalUrl: string | null`, `descriptionText: string | null`, `latestRun: WorkerRunSummary | null`, `limit: number`, `truncated: boolean`, `skippedOrphanCount: number`, `skippedMalformedCount: number`).
- `@job-scout/firestore` (`packages/firestore/src/inbox-store.ts`, re-exported from `packages/firestore/src/index.ts`):
  - `readInboxSnapshot(db: Firestore, options?: { readonly limit?: number }): Promise<InboxSnapshot>`
  - Uses at most one `orderBy` field per query (zero composite indexes, `INV-1`), clamps `limit` to `<= 200`, and skips orphan or malformed documents safely without throwing.
- `@job-scout/web`:
  - `apps/web/src/components/job-inbox.tsx`: exports `JobInbox` (props: `snapshot`, optional `initialVerdictFilter`, `initialSelectedRecordId`, `errorMessage`) and `filterInboxItems(items, verdictFilter)`.
  - `apps/web/src/components/vacancy-details-drawer.tsx`: exports `VacancyDetailsDrawer` (props: `item`, `open`, `onClose`; renders drawer content inline under Node SSR `renderToStaticMarkup` when `open={true}`, e.g. via `slotProps={{ modal: { disablePortal: true } }}` when `typeof document === 'undefined'`, with zero `dangerouslySetInnerHTML`) and `formatVacancyForJobFlow(item)`.

## Acceptance criteria and RED evidence

| Criterion | Protected test file and exact test name                                                                                         | Command                                                                          | Expected RED                                                                            | Observed result and reason                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `packages/firestore/src/inbox-store.test.ts` — `"reads latest worker run summary and joins active vacancies with direct ranks"` | `pnpm exec vitest run --project unit packages/firestore/src/inbox-store.test.ts` | Missing contract export `readInboxSnapshot`                                             | **RED (missing contract):** `TypeError: readInboxSnapshot is not a function` (`packages/firestore/src/inbox-store.test.ts:609`) |
| TR-1      | `packages/firestore/src/inbox-store.test.ts` — `"handles empty collections, orphan ranks, and bounded limits safely"`           | `pnpm exec vitest run --project unit packages/firestore/src/inbox-store.test.ts` | Missing contract export `readInboxSnapshot`                                             | **RED (missing contract):** `TypeError: readInboxSnapshot is not a function` (`packages/firestore/src/inbox-store.test.ts:657`) |
| AC-2      | `apps/web/src/components/job-inbox.test.tsx` — `"renders run summary, filters by verdict, and handles empty or error states"`   | `pnpm exec vitest run --project unit apps/web/src/components/job-inbox.test.tsx` | Missing planned module `@/components/job-inbox`                                         | **RED (missing module):** `Error: Cannot find package '@/components/job-inbox'`                                                 |
| AC-3      | `apps/web/src/components/job-inbox.test.tsx` — `"renders vacancy details with separated quotes and safe external link"`         | `pnpm exec vitest run --project unit apps/web/src/components/job-inbox.test.tsx` | Missing planned module `@/components/job-inbox` / `@/components/vacancy-details-drawer` | **RED (missing module):** `Error: Cannot find package '@/components/job-inbox'`                                                 |
| TR-2      | `apps/web/src/components/job-inbox.test.tsx` — `"renders untrusted vacancy text safely without HTML injection"`                 | `pnpm exec vitest run --project unit apps/web/src/components/job-inbox.test.tsx` | Missing planned module `@/components/job-inbox` / `@/components/vacancy-details-drawer` | **RED (missing module):** `Error: Cannot find package '@/components/job-inbox'`                                                 |
| AC-4      | Absence check: `dangerouslySetInnerHTML` absent in `apps/web/src/components/vacancy-details-drawer.tsx`                         | Static check after Session 2 creates `vacancy-details-drawer.tsx`                | File does not exist yet in Session 1                                                    | Deferred to Session 2 verification (runtime HTML-escaping already covered by TR-2)                                              |

### Unrelated regression checks

- **Affected-package unit tests:** `pnpm exec vitest run --project unit packages/firestore/src/emulator.test.ts apps/web/src/app/api/health/route.test.ts packages/core/src/worker-config.test.ts packages/core/src/screening.test.ts` — **4/4 files passed, 17/17 tests passed**.
- **Formatting & skills checks:**
  - `pnpm exec prettier --check packages/firestore/src/inbox-store.test.ts apps/web/src/components/job-inbox.test.tsx docs/m4-job-inbox-prd.md` — **passed**.
  - `pnpm run lint:skills` — **passed**.
  - `pnpm run lint:architecture` — reported only the two not-yet-implemented modules `@/components/job-inbox` and `@/components/vacancy-details-drawer` (expected in Session 1).

## Pre-freeze craftsmanship review

Applied `clean-code-ts-react`, `code-simplifier`, `engineering-standards.md` (including Complexity justification), and the pre-commit `full-code-review` (Standard + AI Review):

- **Fixture authenticity (`inbox-store.test.ts`):** Pre-commit review caught that manually assembling `rankingInputText` with `JSON.stringify` and a single-span `spanMap` would fail `@job-scout/core`'s strict `readRankingDecisionsProjection(rankingInputText, spanMap)` validation. Replaced with real `prepareRankingDecisionsInputV1` + `sourceRankingObservation` + `readRankingDecisionsProjection` using the existing synthetic profile fixture (`packages/core/src/test-fixtures/ranking/example.json`). Verified all 3 seeded vacancies pass projection validation before hitting the expected `readInboxSnapshot` RED.
- **Boundary cast documentation (`inbox-store.test.ts`):** Added an explicit comment explaining the `fakeDb as unknown as Firestore` test-boundary cast required by `@google-cloud/firestore`'s private class fields.
- **Neutral unknowns in Copy-for-JobFlow (`job-inbox.test.tsx`):** Added an explicit assertion on `formatVacancyForJobFlow(MAYBE_UNKNOWN_ITEM)` verifying neutral unknown wording (`not stated|unknown`) and absence of `"no language required"`.
- **Complexity & CI alignment:**
  - `vitest.config.ts` runs `*.test.ts` under the emulator-free `unit` project (CI job `Format, lint, typecheck, test, build`) and `*.integration.test.ts` under `integration` (CI job `Integration tests (Firestore Emulator)`). Because Issue #77 names `packages/firestore/src/inbox-store.test.ts`, using a focused in-memory `Firestore` test double keeps CI's `check` job offline/deterministic and actively enforces `INV-1` (zero composite indexes, which the Firestore Emulator does not enforce). Session 2 may add a supplementary `packages/firestore/src/inbox-store.integration.test.ts` for live Firestore Emulator round-trip coverage if desired.
  - Because Issue #77 prohibits adding npm dependencies (`jsdom` / `@testing-library/react` are not installed), `apps/web/src/components/job-inbox.test.tsx` uses built-in `react-dom/server` `renderToStaticMarkup` with the real MUI v9 `ThemeProvider` and `theme`.

## Owner review and readiness

- **Status:** Ready for owner handoff review and Session 2 (`implementation-engineer`) on branch `test/77-m4-readonly-job-inbox`.
- **Known limitations:**
  - Interactive client-side click/drawer-toggle behavior cannot be simulated in Node without a DOM library; `job-inbox.test.tsx` covers filtering and drawer rendering via `filterInboxItems`, `initialVerdictFilter`, `VacancyDetailsDrawer`, and `formatVacancyForJobFlow`, while owner manual verification covers desktop/mobile click and keyboard interactions in a real browser.
  - `packages/firestore/src/inbox-store.test.ts` runs against an in-memory Firestore double in `pnpm test` (`unit`); real Firestore Emulator verification can be added as a supplementary `*.integration.test.ts` in Session 2 without touching frozen baseline files.
