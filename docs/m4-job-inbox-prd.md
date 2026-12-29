# PRD: M4 Phase 1 — Private Job Inbox

- **Date:** 2026-12-29
- **Status:** Approved (owner, 2026-12-29)
- **Affected modules:** `packages/core`, `packages/firestore`, `apps/web`, `infra/terraform`, `.github/workflows`
- **Related epic or issue:** M4 — Job Inbox and Search Profiles (follows M5 Phase 1 PRs #71, #73, #74)

## Goal

Give the single owner a private, responsive Material UI web inbox to review JobScout's screened vacancies (`worth_exploring`, `maybe`, `skip`), inspect the latest cloud worker run summary, mark vacancies as saved or dismissed, and copy structured details for manual handoff to JobFlow — all within Google Cloud Free Tier limits.

## Context and project alignment

- Issue #70 (PR #71) and Issue #72/#74 deployed the stateless `job-scout-worker` Cloud Run Job writing to Firestore Native collections (`workerConfig/active`, `workerRuns/<runId>`, `ingestionVacancies`, `screeningDirectRanks`) with zero composite indexes.
- Currently the owner must inspect raw Firestore Console documents. `apps/web` is a Next.js 16 App Router + Material UI v9 foundation shell with `/api/health` and `loadRuntimeConfig`.
- Aligns with [UI/UX plan](ui-ux.md), [architecture](architecture.md), and [ADR-008](decisions/008.md).

## Dependencies

- M5 Phase 1 worker deployed and writing `workerRuns`, `ingestionVacancies`, `screeningDirectRanks` — **Done**.
- Dependency approval for Auth.js / Google OAuth package (required in Slice B before installation; built-in alternatives, typings, license, and footprint will be presented before installing).

## User scenarios

1. **Daily inbox review:** Owner opens the web app, signs in with their allowlisted Google account (`JOBSCOUT_ALLOWED_EMAIL`), sees the latest `workerRuns` status banner and a filtered list of `worth_exploring` / `maybe` vacancies.
2. **Vacancy inspection:** Owner selects a vacancy to inspect employer location vs. Germany remote eligibility, stated language requirements, verdict rationale, blockers, uncertainties, verbatim source quotes separated from model interpretation, and original external link.
3. **Human curation and handoff:** Owner marks a vacancy as `Saved` or `Dismissed` (persisted in Firestore) or copies a formatted summary for JobFlow.
4. **Unauthorized access:** Any unauthenticated or non-allowlisted visitor receives `401`/`403` (or sign-in prompt) and sees zero vacancy, profile, or run data.

## In scope

- Server-side read API in `packages/firestore` for latest `workerRuns` summary and bounded join of `ingestionVacancies` + `screeningDirectRanks` + `vacancyDecisions` (zero composite Firestore indexes).
- Responsive MUI v9 Job Inbox screen, verdict/decision filters, Vacancy Details drawer/view, loading/empty/error states, and Copy-for-JobFlow action.
- Per-vacancy user decision persistence (`vacancyDecisions/<recordId>`: `saved` | `dismissed`, plus reset to `new`).
- Authentication via Google OAuth + single-owner email allowlist (`JOBSCOUT_ALLOWED_EMAIL`), with `JOBSCOUT_MOCK_AUTH=true` strictly local/test-only (already rejected in production by `loadRuntimeConfig`).
- Cloud Run Service Terraform (`infra/terraform/web.tf`, scale to zero `min_instance_count = 0`) and manual `workflow_dispatch` CD workflow (`.github/workflows/deploy-web.yml`).

## Out of scope

- Editing `workerConfig/active`, search profiles, sources, or AI provider settings in the UI.
- Direct JobFlow API integration (deferred to M6).
- Multi-user accounts, RBAC, or billing/quota charts.
- Historical multi-version rank comparison or raw HTML rendering of vacancy descriptions.
- Cloud IAP / Load Balancer (paid, outside Free Tier).

## Key invariants and variation points

- **Invariants:**
  - Zero Firestore composite indexes and zero Firestore TTL policies.
  - All vacancy text is untrusted: render as plain text only (never `dangerouslySetInnerHTML`); external links require `rel="noopener noreferrer"`.
  - Unknown geographic, language, and employment eligibility remain neutrally labeled as unknown (never guessed).
  - Source quotes are visually separated from model interpretation.
  - No unauthenticated read or mutation of vacancy/run/decision data once Slice B lands; `JOBSCOUT_MOCK_AUTH` is rejected in production.
  - No secrets in `NEXT_PUBLIC_*`, client bundles, logs, or Terraform state.
- **Variation points:** Auth provider session check is injected behind a server auth helper (`getAuthenticatedOwner()`) so local emulator/tests use mock auth while production uses Google OAuth + allowlist.

## Input examples and sources

- Firestore `workerRuns` (latest document by `startedAt` / bounded query), `ingestionVacancies`, `screeningDirectRanks`, `vacancyDecisions` (single-doc key `<recordId>`).
- HTTP `POST /api/vacancies/[recordId]/decision` JSON body `{ "decision": "saved" | "dismissed" | "new" }`, validated with Zod.
- Env: `JOBSCOUT_ALLOWED_EMAIL`, `AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` (production via Secret Manager); `JOBSCOUT_MOCK_AUTH=true` (local/test only).

## Priority order and trade-offs

`Security > Correctness & data fidelity > Free-Tier cost > Usability & responsiveness > Feature breadth`

- Permitted: bounded page size (max 200 items per inbox load) to stay well within Firestore 50k reads/day Free Tier.
- Forbidden: public unauthenticated vacancy endpoints, `min_instance_count > 0`, raw HTML injection, client-trusted user IDs.

## Technical constraints

- Package boundaries enforced by `pnpm lint:architecture` (`apps/web` uses `@job-scout/core` and `@job-scout/firestore` public exports only).
- Strict TypeScript, ESM, Zod at every external boundary, deterministic offline unit/emulator tests.
- Cloud Run Service caps: `min_instance_count = 0`, `max_instance_count = 2`, `cpu = 1`, `memory = 512Mi`, request-based billing.

## Functional requirements

- **FR-1:** Show latest `workerRuns` summary (status, timestamps, counts) with graceful empty state when no runs exist.
- **FR-2:** List screened vacancies with verdict badge + text label, title, company, employer location vs. Germany remote eligibility, languages, source, and date; filter by verdict (`worth_exploring`, `maybe`, `skip`, `all`) and decision (`new`, `saved`, `dismissed`, `all`).
- **FR-3:** Open Vacancy Details showing explanation, blockers, uncertainties, verbatim quotes separately from model notes, plain-text description, external link, and Copy-for-JobFlow button.
- **FR-4:** Persist `saved` / `dismissed` / `new` decision per vacancy with explicit feedback and server-side Zod validation.
- **FR-5:** Gate all inbox pages and API routes behind Google OAuth + `JOBSCOUT_ALLOWED_EMAIL` in production; fail closed on missing auth config.

## Non-functional requirements

- Bounded Firestore reads: single inbox load reads at most 250 documents total.
- Accessible MUI controls: status never conveyed by color alone, keyboard navigable, readable at 375px mobile and 1280px desktop.
- Zero `allUsers` on Firestore/Secret Manager; Cloud Run Service public HTTP ingress only with app-layer OAuth + allowlist enforced on every non-`/api/health` route.

## Acceptance criteria

- **AC-M4-1:** Latest `workerRuns` summary renders with counts and graceful empty state (Slice A).
- **AC-M4-2:** Screened vacancies render with verdict filters, neutral unknowns, separated quotes vs. interpretation, plain-text XSS safety, and Copy-for-JobFlow (Slice A).
- **AC-M4-3:** `saved` / `dismissed` / `new` decisions persist in Firestore behind Zod validation (Slice B).
- **AC-M4-4:** Non-`/api/health` routes require Google OAuth + `JOBSCOUT_ALLOWED_EMAIL` in production and fail closed when misconfigured (Slice B).
- **AC-M4-5:** `apps/web` Cloud Run Service Terraform (`min_instance_count = 0`, Free Tier caps, offline `mock_provider` tests) and manual WIF `deploy-web.yml` workflow pass offline checks (Slice C).

## Test requirement sketch

- Firestore Emulator integration tests for `readInboxSnapshot` and `vacancyDecisions` persistence (populated, empty, orphan rank, malformed doc, bounded limit).
- Deterministic React/Vitest component tests for `JobInbox` and `VacancyDetailsDrawer` (filtering, empty/error states, HTML-escaping, safe external links, separated quotes).
- Route handler auth/authorization tests (unauthenticated, non-allowlisted email, allowlisted email, invalid body).
- Offline Terraform `mock_provider "google" {}` tests for `web.tf`.

## Edge cases and failure scenarios

- Empty Firestore (no `workerRuns` or no `screeningDirectRanks`) renders a clear empty state without crashing.
- Orphan rank record without matching `ingestionVacancies` doc is skipped safely, never throws 500.
- Malformed Firestore doc is skipped/logged safely without leaking raw descriptions or stack traces.
- Missing `JOBSCOUT_ALLOWED_EMAIL` or OAuth secrets in production fails closed at startup (`validateRuntimeConfigOrExit`).

## Open questions

- Before Slice B: confirm Auth.js (`next-auth`) vs. lightweight custom OIDC helper during dependency approval.

## Documentation to update

- `docs/m4-job-inbox-prd.md` (this document)
- `docs/roadmap.md`
- `docs/architecture.md`
- `infra/terraform/README.md` (Slice C)

## Proposed subtask breakdown

1. **Slice A (Issue A) — Read-only Job Inbox + Details:** `AC-M4-1`, `AC-M4-2` (zero new npm dependencies).
2. **Slice B (Issue B) — Auth + Save/Dismiss:** `AC-M4-3`, `AC-M4-4` (depends on Slice A + dependency approval).
3. **Slice C (Issue C) — Cloud Run Service Terraform + CD:** `AC-M4-5` (depends on Slice B).
