# Test Engineer handoff — M4 Slice B (Google OAuth single-owner auth + vacancy Save/Dismiss persistence)

## Approved scope and Git references

- **Approved PRD:** `docs/m4-job-inbox-prd.md` (`FR-4`, `FR-5`, `AC-M4-3`, `AC-M4-4`), approved by owner on 2026-12-29.
- **Auth dependency approval:** Owner approved **Option B** — lightweight custom OIDC helper using Node built-in `crypto` / `fetch` (zero new npm dependencies, zero lockfile changes).
- **Issue scope approval:** Owner approved the validated M4 Slice B scope (passed `node scripts/issue-contract.ts`) before branch creation and test authoring.
- **Base branch and full SHA:** `main` @ `b79394884eb5d7d3cfee4b41bab10fbafbd4769d` (PR #78, M4 Slice A).
- **Task branch:** `test/m4-slice-b-auth-decisions`
- **Frozen test baseline full SHA:** `9db45af2a2be59ba473a64739c9f87be3c0df0cf` (`test: define M4 Slice B auth and vacancy decision behavior`)

## Protected files

The following frozen test files were committed in `9db45af2a2be59ba473a64739c9f87be3c0df0cf` and must be preserved unchanged by Session 2 (Implementation Engineer) unless the owner explicitly approves a baseline update:

- `packages/core/src/inbox-decisions.test.ts`
- `packages/firestore/src/inbox-decisions.test.ts`
- `apps/web/src/server/auth.test.ts`
- `apps/web/src/server/decision-route.test.ts`
- `apps/web/src/components/job-inbox-decisions.test.tsx`

No production files or nonfunctional scaffolding were modified in Session 1.

## Acceptance criteria and RED evidence

| Criterion                          | Protected test file and exact test name                                                                                                                     | Command                                                                                    | Expected RED                                                          | Observed result and reason                                                                                                                               |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1 (`AC-M4-3`)                   | `packages/core/src/inbox-decisions.test.ts` "validates vacancy decision records and request payloads"                                                       | `pnpm exec vitest run --project unit packages/core/src/inbox-decisions.test.ts`            | Missing contract export in `@job-scout/core`                          | **RED (missing contract):** `AssertionError: expected undefined to deeply equal [ 'new', 'saved', 'dismissed' ]` (`VACANCY_DECISIONS` not yet exported). |
| AC-2 / TR-1 (`AC-M4-3`)            | `packages/firestore/src/inbox-decisions.test.ts` "persists decisions, defaults missing docs to new, and skips malformed decision docs"                      | `pnpm exec vitest run --project unit packages/firestore/src/inbox-decisions.test.ts`       | Missing `VACANCY_DECISIONS_COLLECTION` / `saveVacancyDecision` export | **RED (missing contract):** `AssertionError: expected undefined to be 'vacancyDecisions'`.                                                               |
| AC-3 / TR-2 (`AC-M4-4`)            | `apps/web/src/server/auth.test.ts` "enforces allowlist and fails closed when auth config is missing"                                                        | `pnpm exec vitest run --project unit apps/web/src/server/auth.test.ts`                     | Missing module `@/server/auth`                                        | **RED (missing module):** `Error: Cannot find package '@/server/auth'`.                                                                                  |
| AC-4 / AC-6 (`AC-M4-3`, `AC-M4-4`) | `apps/web/src/server/decision-route.test.ts` "enforces auth matrix and validates decision request body" & "keeps /api/health public without authentication" | `pnpm exec vitest run --project unit apps/web/src/server/decision-route.test.ts`           | Missing module `@/server/vacancy-decision-handler`                    | **RED (missing module):** `Error: Cannot find package '@/server/vacancy-decision-handler'`.                                                              |
| AC-5 (`AC-M4-3`)                   | `apps/web/src/components/job-inbox-decisions.test.tsx` "renders decision filters and accessible save, dismiss, and reset controls"                          | `pnpm exec vitest run --project unit apps/web/src/components/job-inbox-decisions.test.tsx` | Behavioral RED: `filterInboxItems` ignores decision filter            | **RED (behavioral):** `filterInboxItems(items, 'all', 'new')` returned all 3 items instead of only `[NEW_ITEM.recordId]`.                                |

### Unrelated existing regression evidence

- Command: `pnpm exec vitest run --project unit packages/firestore/src/inbox-store.test.ts apps/web/src/components/job-inbox.test.tsx apps/web/src/app/api/health/route.test.ts packages/core/src/runtime-config.test.ts`
- Result: **4 passed (4), 20 passed (20)** — zero regressions on existing Slice A and runtime config suites.

## Pre-freeze craftsmanship review

- **Guidance applied:** `clean-code-ts-react`, `code-simplifier`, `typescript-engineering`, `firestore`, `nextjs-fullstack`, `security-review`, `frontend-ui-ux`, and pre-commit `full-code-review`.
- **Determinism & fixtures:** All tests run 100% offline with fixed clocks/timestamps (`NOW_MS`, `FIXED_ISO`, `OBSERVED_AT`), deterministic UUIDs/hashes, and `@job-scout/core`-valid vacancy fixtures (`availability.reason` values `'jobicy_active'` and `'himalayas_200'`). `InMemoryDecisionsFirestoreDouble` enforces INV-1 (no composite indexes, bounded `getAll` lookup for `vacancyDecisions/<recordId>`).
- **Review findings & disposition:**
  - Fixed architecture boundary violation in `packages/core/src/inbox-decisions.test.ts` (changed self-import from `'@job-scout/core'` to `'./index.ts'`; `node scripts/architecture.ts` now reports only the two expected not-yet-implemented `@/server/*` modules).
  - Added explicit boundary justification comment for `fakeDb as unknown as Firestore` in `packages/firestore/src/inbox-decisions.test.ts`.
  - Added boundary cases for empty/whitespace `recordId` (`400`) in `apps/web/src/server/decision-route.test.ts` and `JOBSCOUT_ENV=local` with `JOBSCOUT_MOCK_AUTH=false` (`401`) in `apps/web/src/server/auth.test.ts`.
  - Retained self-contained `InMemoryDecisionsFirestoreDouble` in `packages/firestore/src/inbox-decisions.test.ts` to avoid modifying Slice A's `inbox-store.test.ts` in Session 1.
- **Formatting & lint evidence:**
  - `pnpm exec prettier --check` on all 5 frozen test files: **passed (0 issues)**.
  - `pnpm exec eslint --max-warnings=0` on all 5 frozen test files: **0 warnings**, 0 style/smell issues (remaining errors are exclusively `@typescript-eslint/no-unsafe-*` on the not-yet-implemented Slice B exports/modules).

## Owner review and readiness

- **Readiness:** Ready for owner handoff review and a fresh **Session 2 (Implementation Engineer)** conversation on branch `test/m4-slice-b-auth-decisions`.
- **Public contracts expected by Session 2:**
  - `packages/core`: `VACANCY_DECISIONS`, `vacancyDecisionSchema`, `vacancyDecisionRecordSchema`, `vacancyDecisionRequestSchema`, `VacancyDecision`, `VacancyDecisionRecord`, `VacancyDecisionRequest`, and `decision: vacancyDecisionSchema.default('new')` on `inboxVacancyItemSchema`.
  - `packages/firestore`: `VACANCY_DECISIONS_COLLECTION = 'vacancyDecisions'`, `saveVacancyDecision(db, input)`, and bounded `getAll` decision lookup inside `readInboxSnapshot`.
  - `apps/web`:
    - `apps/web/src/server/auth.ts`: `OWNER_SESSION_COOKIE_NAME`, `createOwnerSessionToken`, `verifyOwnerSessionToken`, `getAuthenticatedOwner`, plus Google OAuth PKCE/OIDC routes (`/api/auth/login`, `/api/auth/callback`, `/api/auth/logout`) using Node built-in `crypto` / `fetch`.
    - `apps/web/src/server/vacancy-decision-handler.ts`: `handleVacancyDecisionPost(request, context, deps)` delegated from `apps/web/src/app/api/vacancies/[recordId]/decision/route.ts` (`POST` only, keeping Next.js App Router route exports valid).
    - Auth gating on `apps/web/src/app/page.tsx` and all non-`/api/health` API routes; `/api/health` remains public.
    - `apps/web/src/components/job-inbox.tsx`: decision filter (`all`, `new`, `saved`, `dismissed`), `filterInboxItems(items, verdictFilter, decisionFilter)`, `initialDecisionFilter`, and accessible `Save` / `Dismiss` / `Reset to new` controls with explicit success/error feedback.
- **Note for Session 2:** When `decision` is added to `InboxVacancyItem`, existing fixtures in `apps/web/src/components/job-inbox.test.tsx` will need `decision` (or default handling) if TypeScript requires it on the `InboxVacancyItem` literal type.
