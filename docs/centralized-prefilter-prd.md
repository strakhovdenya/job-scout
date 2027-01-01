# PRD: Centralized Cross-Source Prefilter & Diagnostic Title Corpus

- **Date:** 2027-01-01
- **Status:** Approved (owner, 2027-01-01)
- **Affected modules:** `packages/core`, `apps/worker`
- **Related epic or issue:** Follows Greenhouse Phase 2.1 (`docs/greenhouse-phase2-prefilter-prd.md`) and Ashby Source Slice 2 (PR #105)

## Goal

Eliminate wasted Firestore writes, detail fetches, and Gemini screening quota across **all four** ingestion sources (`jobicy`, `himalayas`, `greenhouse`, `ashby`) by unifying filtering into one centralized cross-source prefilter applied at the earliest safe stage of every source, and protect rule changes with an anonymized title-corpus regression test that outputs a structured failure analysis.

## Context and project alignment

- Production review of `1,385` ingested vacancies (`1,228` unique titles) revealed three structural gaps:
  1. **Broad single-word matching vs phrase exclusions:** Relying on broad `"engineer"` in `titleIncludeKeywords` admitted non-target technical roles (`FinOps Engineer`, `Multigres Engineer`, `Performance Engineer`, `Design Engineer`, `Platform Engineer`, `Forward Deployed Engineer`, `Senior Fraud Prevention Engineer`, `Platform Quality Engineer`). Replacing broad single-word exclusions with phrase-based exclusions (`"platform engineer"`, `"fraud prevention"`, `"design engineer"`, etc.) prevents false negatives on real software development roles (e.g., `Senior Software Engineer, Frontend (Platform)`, `Senior Software Engineer, Fullstack (Repayments UX)`), but requires raising `titleExcludeKeywords` above the current `max(100)` schema cap.
  2. **Early ingestion gap on `himalayas` and `jobicy`:** `registry.ts` currently wires `applyPrefilter` only for `greenhouse` and `ashby`. `himalayas` and `jobicy` persist all fetched items to Firestore (`ingestionVacancies`) before `prefilterCandidates` runs prior to Gemini, wasting Firestore writes, `maxRecords`/`maxRetainedRecords` capacity, and (for `jobicy`) future status-check requests.
  3. **Duplicated filter logic and unguarded rule edits:** Token matching and filter evaluation are duplicated across `greenhouse-filter.ts`, `ashby-filter.ts`, and `screening/prefilter.ts`, and there is no regression suite verifying rule changes against the owner-approved anonymized title corpus (`411 KEEP` / `817 DROP`).
- Aligns with [product vision](product-vision.md), [architecture](architecture.md), [engineering standards](engineering-standards.md), and Free-Tier governance.

## Dependencies

- `workerConfig/active` (`workerPrefilterSchema`) and `SourceStrategy` registry (`apps/worker/src/ingestion/sources/registry.ts`) — **Done** (PR #99, PR #105).
- Owner approval of the anonymized `1,228`-title classification corpus (`411 KEEP` / `817 DROP`, 2027-01-01) — **Done**.

## User scenarios

1. **Single centralized rule set controls all 4 sources:** The owner maintains one `prefilter` block in `workerConfig/active` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`, optional `seniorityExcludeKeywords`, optional `departmentIncludeKeywords` / `departmentExcludeKeywords`) without duplicating keyword lists per source.
2. **Earliest-stage filtering on all 4 sources:**
   - `greenhouse`: drops non-matching jobs at Step 1 (`/departments` index) before `GET /jobs/<id>` and Firestore writes.
   - `ashby`: drops non-matching jobs at decode time before HTML normalization and Firestore writes.
   - `himalayas`: drops non-matching jobs at decode time (after `over_delivery` and pagination checks) before normalization and Firestore writes, using title, location, and `seniority`.
   - `jobicy`: drops non-matching jobs at decode time (after `over_delivery` and cursor checks) before normalization and Firestore writes, using title, location, and `jobLevel`.
   - `prefilterCandidates` (pre-ranking): remains as a fast in-memory safety net for already-stored vacancies when rules tighten between runs.
3. **Diagnostic regression test on rule changes:** Whenever filter rules or matching semantics change, `pnpm test` / `pnpm check` runs the anonymized `1,228`-title corpus test. If any `KEEP` title is erroneously dropped or any `DROP` title erroneously passes, the test fails with a clear diagnostic report listing each mismatched title, the exact matched rule (or `no_include_match`), and the top offending keywords.

## In scope

- **Core schema updates (`packages/core`):**
  - Raise `titleIncludeKeywords` cap from `64` to `128` and `titleExcludeKeywords` cap from `100` to `300` in `workerPrefilterSchema`, `greenhouseFiltersSchema`, and `ashbyFiltersSchema`.
  - Add optional `seniorityExcludeKeywords` (`max(64)`), `departmentIncludeKeywords` (`max(32)`), and `departmentExcludeKeywords` (`max(32)`) to `workerPrefilterSchema` (all optional, 100% backward-compatible).
- **Centralized candidate filter (`apps/worker`):**
  - Consolidate duplicated filter logic from `greenhouse-filter.ts`, `ashby-filter.ts`, and `screening/prefilter.ts` into one shared module built on `keyword-match.ts`, with both boolean evaluation (`matchesCandidateFilter`) and structured diagnostics (`diagnoseCandidateFilter`).
  - Wire `applyPrefilter` for **all 4 sources** (`jobicy`, `himalayas`, `greenhouse`, `ashby`) in `registry.ts` so `himalayas` and `jobicy` drop non-matching items before normalization and Firestore persistence while preserving `over_delivery` and pagination/cursor invariants.
  - Propagate global `departmentIncludeKeywords` and `departmentExcludeKeywords` from `workerConfig.prefilter` into `greenhouse` and `ashby` (fail-open for `himalayas` and `jobicy` which have no departments).
  - Enforce `seniorityExcludeKeywords` (fail-open when seniority is absent/blank) in `himalayas`, `jobicy`, and pre-ranking `prefilterCandidates`.
- **Anonymized title-corpus fixture & diagnostic Vitest test (`apps/worker`):**
  - Commit the owner-approved anonymized corpus fixture (`411 keep` / `817 drop` unique titles only — zero company names, URLs, IDs, descriptions, or personal data) alongside the reference rule preset.
  - Add a deterministic Vitest test that verifies `0` false negatives and `0` false positives and formats an actionable diagnostic report (FN list + rule, FP list + rule, top offending keywords) on any regression.

## Out of scope

- Modifying live production `workerConfig/active` in GCP Firestore (separate owner-authorized operational step after deployment).
- Adding regex or custom DSL filtering (ReDoS risk; keep token-boundary-safe normalized phrase matching).
- Storing company names, job URLs, descriptions, or raw provider payloads in Git fixtures.
- Changes to `apps/web`, `packages/agent`, `packages/firestore`, or `infra/terraform`.

## Key invariants and variation points

- **Invariants:**
  - **Fail-open on missing metadata:** Missing/blank `department`, `location`, or `seniority` never causes a vacancy to be dropped by inclusion/seniority rules.
  - **Provider protocol integrity:** `himalayas` and `jobicy` `over_delivery` checks (`rawCount > maxItems`), Jobicy `jobCount === rawCount` validation, and `next` page/cursor computation must evaluate the **raw** provider array length before prefiltering.
  - **Zero-migration backward compatibility:** Existing `workerConfig/active` documents omitting new optional fields continue to parse cleanly.
  - **Privacy & policy compliance:** The Git title-corpus fixture contains **only** job title strings (`keep: string[]`, `drop: string[]`) — no company names, board tokens, URLs, or personal data.
  - **No ReDoS / zero new dependencies:** Plain normalized token-boundary phrase matching only.
- **Variation points:**
  - Active filter rules live in Firestore `workerConfig/active.prefilter`; source-specific field extraction remains isolated in each source adapter.

## Input examples and sources

- **Firestore `workerConfig/active`:** `prefilter` object with `titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`, `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`.
- **Wire payloads (in-memory HTTP JSON):**
  - `himalayas`: `{ title, locationRestrictions, seniority, ... }`
  - `jobicy`: `{ jobTitle, jobGeo, jobLevel, ... }`
  - `greenhouse`: `{ title, location: { name }, departments: [{ name }], ... }`
  - `ashby`: `{ title, department, team, location, secondaryLocations, ... }`
- **Git fixture (`JSON`):** `{ keep: string[], drop: string[] }` containing `1,228` anonymized job titles (`411 keep`, `817 drop`).

## Priority order and trade-offs

`Security & policy compliance > Correctness & fail-open invariants > Free-Tier resource savings (Firestore writes + detail fetches + Gemini quota) > Maintainability (single filter engine)`

- **Permitted trade-offs:** Keeping `prefilterCandidates` before Gemini as an in-memory safety net even after all 4 sources filter at ingestion time (negligible `< 10 ms` cost, protects against stale 7-day-TTL Firestore records when rules tighten).
- **Forbidden trade-offs:** Dropping vacancies with unknown location/department/seniority; breaking `over_delivery` or pagination on `himalayas`/`jobicy`; committing company names or raw vacancy payloads to Git.

## Technical constraints

- Strict TypeScript, ESM, `erasableSyntaxOnly`, `.ts` relative imports, `pnpm lint:architecture` clean.
- Zero new npm dependencies.
- Keep `jobicyFiltersSchema` and `himalayasFiltersSchema` scoped strictly to upstream API query parameters (do not duplicate keyword arrays into their Firestore schemas).

## Functional requirements

- **FR-1 (Expanded core prefilter contracts):** Raise `titleIncludeKeywords` max to `128` and `titleExcludeKeywords` max to `300` in `workerPrefilterSchema`, `greenhouseFiltersSchema`, and `ashbyFiltersSchema`; add optional `seniorityExcludeKeywords`, `departmentIncludeKeywords`, and `departmentExcludeKeywords` to `workerPrefilterSchema`.
- **FR-2 (Unified candidate filter with diagnostics):** Provide one shared candidate-filter module in `apps/worker` supporting `titleInclude`, `titleExclude`, `locationInclude` (with `isWorldwide` pass-through), `departmentInclude`, `departmentExclude`, and `seniorityExclude` (fail-open on missing metadata), plus a structured diagnostic function reporting the exact matched/missing rule.
- **FR-3 (Early ingestion prefiltering for all 4 sources):**
  - Merge `workerConfig.prefilter` (including department keywords) into `greenhouse` and `ashby`.
  - Apply `workerConfig.prefilter` (title, location, seniority) inside `himalayas` and `jobicy` page reading after raw envelope/`over_delivery`/pagination validation and before normalization and Firestore persistence.
  - Apply `seniorityExcludeKeywords` in `screening/prefilter.ts` as well.
- **FR-4 (Anonymized title-corpus regression suite with failure analysis):** Commit the owner-approved anonymized `1,228`-title fixture (`411 keep`, `817 drop`) and a Vitest test suite that asserts exact classification and emits a structured FN/FP diagnostic report (grouped by title and matched rule + top offending rules) on any mismatch.

## Non-functional requirements

- **NFR-1:** Filtering `2,800` candidates against `300` exclude keywords and `128` include keywords executes in `< 20 ms` in memory with zero extra Firestore I/O.
- **NFR-2:** `pnpm check` and `pnpm build` pass deterministically offline.

## Acceptance criteria

- **AC-1:** `workerPrefilterSchema`, `greenhouseFiltersSchema`, and `ashbyFiltersSchema` accept up to `128` `titleIncludeKeywords` and `300` `titleExcludeKeywords`, validate optional `seniorityExcludeKeywords` / `departmentIncludeKeywords` / `departmentExcludeKeywords` on `workerPrefilterSchema`, remain backward-compatible when omitted, and reject oversized/blank entries.
- **AC-2:** The shared candidate-filter module evaluates title, location (worldwide + fail-open), department (fail-open), and seniority (fail-open) consistently across `greenhouse`, `ashby`, `himalayas`, `jobicy`, and `screening/prefilter.ts`, and returns structured match/drop diagnostics.
- **AC-3:** `himalayas` and `jobicy` drop non-matching items before normalization and Firestore persistence when `workerConfig.prefilter` is configured, while still detecting `over_delivery` on raw provider counts and preserving `next` pagination/cursor when a page filters down to `0` surviving items.
- **AC-4:** `applyPrefilterForEffectiveSource` propagates global `workerConfig.prefilter` (including `departmentIncludeKeywords` / `departmentExcludeKeywords` for ATS boards) across all 4 sources in `registry.ts`.
- **AC-5:** The anonymized `1,228`-title corpus test passes with `0` false negatives and `0` false positives against the approved rule set, and its diagnostic formatter produces a structured FN/FP analysis with exact rule attribution when rules regress.

## Test requirement sketch

- Unit tests in `packages/core/src/worker-config.test.ts` and `packages/core/src/ingestion/source-settings.test.ts` for schema bounds and optional fields.
- Unit tests in `apps/worker` for the unified candidate filter, `himalayas` and `jobicy` early filtering + `over_delivery`/pagination preservation, `registry.ts` prefilter propagation across all 4 sources, `screening/prefilter.ts` seniority exclusion, and the `1,228`-title corpus regression + diagnostic failure report.
- Manual owner check (not gated): updating `workerConfig/active` in production Firestore after deployment.

## Edge cases and failure scenarios

- A `himalayas` or `jobicy` page returns `20` or `50` raw items, all filtered out (`kept.length === 0`), while `hasMore` / `nextCursor` is non-null → must still return `next` cursor so subsequent pages are scanned without stopping early, and must write `0` Firestore observations for that page.
- A `himalayas` or `jobicy` page returns `rawCount > maxItems` even if filtered count `<= maxItems` → must still fail with `over_delivery`.
- A `himalayas` vacancy has `locationRestrictions: []` (worldwide) → must pass `locationIncludeKeywords`.
- A `jobicy` vacancy has `jobLevel: "Any"` or missing `jobLevel` → treated as unknown seniority (fail-open for `seniorityExcludeKeywords`).
- `C++` / `C#` normalization (`c`) and `Go` token matching are explicitly covered by the anonymized corpus test so accidental over-matching is caught immediately.

## Open questions

None — all scope and corpus decisions were approved by the owner on 2027-01-01.

## Documentation to update

- `docs/roadmap.md` (record centralized cross-source prefilter delivery after PR merge).
- `docs/centralized-prefilter-prd.md` and `docs/centralized-prefilter-technical-plan.md`.
