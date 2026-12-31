# PRD: Greenhouse Phase 2 (Two-Step Strategy) & Cross-Source Pre-Ranking Filter

- **Date:** 2026-12-30
- **Status:** Approved (owner, 2026-12-30)
- **Affected modules:** `packages/core`, `apps/worker`
- **Related epic or issue:** Source Expansion Phase 2 — follows [Greenhouse Phase 1 PRD](greenhouse-source-prd.md) (Approved 2026-12-30) and production validation (`job-scout-worker-knfd6`)

## Goal

Eliminate wasted Gemini Free Tier quota and unlock oversized Greenhouse boards (`> 4 MiB` with `?content=true`) by:

1. Giving Greenhouse its own dedicated, modular **two-step ingestion strategy** (`list without ?content=true` → conservative in-board filter → `fetch /jobs/<jobId>` only for surviving candidates) in separate `greenhouse-*.ts` modules.
2. Adding a configurable **cross-source pre-ranking filter** (`prefilter`) in `workerConfig/active` that filters out clearly out-of-scope roles (such as `Principal`, `Architect`, `Data Scientist`, `Lead RF Test & Integration Engineer`, hardware/embedded/non-engineering roles) across **all** sources (`jobicy`, `himalayas`, `greenhouse`) **before** Gemini ranking.

## Context and project alignment

- Production run `job-scout-worker-knfd6` (2026-12-30, 58 live Greenhouse boards) proved Greenhouse Phase 1 end-to-end (`898` retained vacancies, `231` ranked, `4` new `maybe`), and surfaced three concrete operational bottlenecks:
  1. **Oversized boards dropped by `4 MiB` limit:** 7 boards (including major employers with `> 4 MiB` `?content=true` payloads such as 245–720 job boards) failed `maxFeedBodyBytes` and returned 0 vacancies.
  2. **Non-EU / US-only roles consuming Gemini quota:** ~18% of ingested Greenhouse roles were explicitly US/Canada/India/Brazil/APAC-only because Greenhouse API does not support server-side location filtering.
  3. **Out-of-scope titles across all sources burning Gemini RPD:** Roles like `Lead RF Test & Integration Engineer`, `Data Scientist, Enterprise Analytics`, `Principal ...`, and `Architect ...` passed broad department filters (or came from `jobicy`/`himalayas`) and consumed Gemini calls only to return `skip`.
- Aligns with [product vision](product-vision.md), [architecture](architecture.md), [engineering standards](engineering-standards.md), and Free-Tier governance (protecting `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN` and `512Mi` Cloud Run Job memory).

## Dependencies

- Greenhouse Phase 1 (Slices 1–3, PRs #84–#87) and production fixes (PRs #88–#90) — **Done**.
- `workerConfig/active` and `workerRuns/*` in `packages/core/src/worker-config.ts` and `packages/firestore/src/worker-store.ts` — **Done**.

## User scenarios

1. **Large Greenhouse boards (`> 4 MiB` with content) are ingested cleanly:** The worker fetches `GET /v1/boards/<token>/jobs` **without** `?content=true` (~200–500 KB even for 700-job boards), applies in-board department, location, and title filters, and fetches full descriptions (`GET /v1/boards/<token>/jobs/<jobId>`) only for the small surviving subset.
2. **Out-of-scope roles filtered across all sources before Gemini:** A `Principal Solutions Architect` from `himalayas`, a `Data Scientist, Enterprise Analytics` from `greenhouse`, and a `Lead RF Test & Integration Engineer` from `jobicy` are excluded by the owner's `prefilter.titleExcludeKeywords` in `workerConfig/active` before `runDirectRanking` runs — spending `0` Gemini tokens, not cluttering the Inbox, and incrementing `prefilteredCount` in `workerRuns/<runId>`.
3. **Unknown fields are preserved (fail-open):** A vacancy with missing/empty `departments` or missing/empty `locationText` is **never** dropped by department or location inclusion filters, preserving JobScout's conservative screening invariant.
4. **Owner tunes filters without redeploying:** Owner updates `prefilter` or `sources.greenhouse.settings.filters` in Firestore `workerConfig/active`; the next Cloud Run Job execution validates the config with Zod and applies the new rules immediately.

## In scope

- **Core contracts (`packages/core`):**
  - Extend `greenhouseFiltersSchema` with optional `departmentExcludeKeywords`, `locationIncludeKeywords`, and `titleExcludeKeywords` (bounded string arrays, all optional for backward compatibility).
  - Extend `greenhouseBudgetsSchema` with optional or bounded detail-fetch budget (e.g., `maxDetailFetches` / reuse `maxFeedAttempts` cleanly without breaking existing configs).
  - Add optional `prefilter` block (`titleExcludeKeywords`, optional `locationIncludeKeywords`) to `workerJobConfigSchema` so cross-source pre-filtering is configured in Firestore `workerConfig/active`.
  - Add optional `prefilteredCount` (`z.int().min(0).default(0)`) to `workerRunSummarySchema` (backward-compatible with existing `workerRuns` documents in Firestore and `apps/web`).
- **Dedicated Greenhouse Phase 2 strategy (`apps/worker/src/ingestion/sources/greenhouse-*.ts`):**
  - New cohesive `greenhouse-filter.ts` module owning conservative (fail-open) department, location, and title filtering.
  - Update `greenhouse-wire.ts` and `greenhouse.ts` to support the two-step flow:
    1. Fetch lightweight board listing (`GET /v1/boards/<token>/jobs`, no `?content=true`).
    2. Filter lightweight entries via `greenhouse-filter.ts` (before `maxRecords` and before fetching details).
    3. Fetch full job details (`GET /v1/boards/<token>/jobs/<jobId>`) only for surviving entries, with per-job fault isolation (a single `404`/`5xx`/timeout on one job detail never aborts the board or run), bounded spacing/timeouts/caps, and HTML description normalization via `greenhouse-vacancy.ts`.
  - Update `production-pipeline.ts` SSRF `isAllowedTarget` for Greenhouse to allow both `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs` and `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs/<numericJobId>` (rejecting all other paths, tokens, hosts, and redirects).
- **Cross-source pre-ranking filter (`apps/worker/src/screening/prefilter.ts` & `production-pipeline.ts`):**
  - New cohesive `prefilter.ts` module applying `workerConfig.prefilter` (`titleExcludeKeywords`, optional `locationIncludeKeywords`) across all deduplicated candidates (`jobicy`, `himalayas`, `greenhouse`) right before `runDirectRanking`.
  - Record `prefilteredCount` in `workerRuns/<runId>` and structured logs.
- **Deterministic offline unit tests** across `packages/core` and `apps/worker` using synthetic `.example` data.

## Out of scope

- Storing excluded vacancies as synthetic `skip` records in `screeningDirectRanks` (owner chose: drop before Gemini, `0` tokens, do not clutter Inbox, track via `prefilteredCount`).
- Hardcoding owner-specific exclusion keyword lists or real company board lists in Git.
- Adding new ATS providers (`ashby`, `lever`, etc.) or `boards-api.eu.greenhouse.io`.
- Regex-based user filters in Firestore (ReDoS risk; use safe case-insensitive substring / token matching only).
- Changes to `apps/web` UI, `packages/agent`, `packages/firestore` composite indexes, or `infra/terraform`.

## Key invariants and variation points

- **Invariants:**
  - **Fail-open on unknown metadata:** Missing/empty `departments` passes `departmentIncludeKeywords`; missing/empty `location` passes `locationIncludeKeywords`; missing/empty `prefilter` in `workerConfig/active` is a no-op (zero breaking changes to existing configs).
  - **No ReDoS / safe matching:** All keyword filters use plain case-insensitive normalized substring or word-boundary-safe matching (no arbitrary user-supplied `RegExp`).
  - **SSRF isolation:** Greenhouse requests remain pinned to `https://boards-api.greenhouse.io` with configured `boardToken` and (for detail fetches) positive integer `jobId` (`/v1/boards/<token>/jobs` or `/v1/boards/<token>/jobs/<id>`), redirects disabled, private IPs blocked.
  - **Zero-migration backward compatibility:** Existing `workerConfig/active` docs without `prefilter` or new Greenhouse filter fields, and existing `workerRuns/*` docs without `prefilteredCount`, continue to parse cleanly.
  - **Per-board and per-job fault isolation:** A single broken board or single broken job detail fetch never aborts healthy boards or jobs.
  - **Zero new npm dependencies and zero real company lists or personal data in Git.**
- **Variation points:**
  - Filter keyword lists (`titleExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`) live in Firestore `workerConfig/active`.
  - Transport, clock, and sleep remain injected for deterministic offline tests.

## Priority order and trade-offs

`Security & SSRF isolation > Data fidelity (fail-open on unknown) > Free-Tier quota & memory efficiency > Modular separation of Greenhouse strategy > Exhaustive coverage of every board`

- **Permitted trade-offs:**
  - Making per-job detail requests (`GET /jobs/<jobId>`) only for filtered candidates instead of downloading 5+ MB monolithic `?content=true` blobs — slightly more small HTTP requests, dramatically lower memory, unlocks large boards, and saves ~80–90% bandwidth.
  - Bounding per-run detail fetches so a single unusually large board cannot exhaust the run's time budget.
- **Forbidden trade-offs:**
  - Filtering out vacancies when location or department is unknown/missing.
  - Accepting raw regex strings from Firestore config.
  - Modifying `jobicy` or `himalayas` wire/adapter logic to accommodate Greenhouse's two-step strategy.

## Complexity justification (KISS and YAGNI)

- **Two-step Greenhouse fetch (`list` → `filter` → `detail`):** Concrete production need — `celonis` (4.3 MB) and `stripe` (5.7 MB) exceeded `4 MiB` with `?content=true` and were dropped completely, while downloading full HTML for 5,000+ unscreened jobs wastes bandwidth and RAM.
- **Separate `greenhouse-filter.ts` and `screening/prefilter.ts`:** Concrete need — isolates Greenhouse's pre-detail filtering from cross-source pre-ranking filtering, keeping `jobicy`/`himalayas` untouched and making both modules trivially testable in isolation.
- **Plain normalized keyword matching (no custom DSL / no regex):** Concrete need — covers `Principal`, `Architect`, `Data Scientist`, `RF Test`, `Embedded`, `Germany`, `Remote`, etc. with zero ReDoS risk and minimal code.
- **Deferred (YAGNI):** Persistent `updated_at` skip-cache lookup inside `greenhouse.ts` can be evaluated in the technical plan (keep only if simple via existing repository seam; do not add new Firestore collections or indexes).

## Functional requirements

- **FR-1 (Core schema extensions):**
  - Extend `greenhouseFiltersSchema` with optional `departmentExcludeKeywords`, `locationIncludeKeywords`, and `titleExcludeKeywords` (each bounded array of non-blank strings).
  - Add optional `prefilter` (`titleExcludeKeywords`, optional `locationIncludeKeywords`) to `workerJobConfigSchema`.
  - Add `prefilteredCount` (default `0`) to `workerRunSummarySchema`.
- **FR-2 (Dedicated Greenhouse filter module):**
  - Create `apps/worker/src/ingestion/sources/greenhouse-filter.ts` evaluating `departmentIncludeKeywords` (fail-open on empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on empty), and `titleExcludeKeywords` on lightweight Greenhouse job metadata.
- **FR-3 (Greenhouse two-step fetch & SSRF guard):**
  - Fetch board index via `GET https://boards-api.greenhouse.io/v1/boards/<token>/jobs` (without `?content=true`).
  - Filter index items via `greenhouse-filter.ts`, enforce `remainingItems` and per-run detail-fetch bounds, then fetch full job JSON via `GET https://boards-api.greenhouse.io/v1/boards/<token>/jobs/<jobId>` for each surviving item (isolating individual job detail errors).
  - Extend `isAllowedTarget` in `production-pipeline.ts` to allow `/v1/boards/<configuredToken>/jobs/<numericId>` while rejecting unconfigured tokens, non-numeric IDs, path traversal, other hosts, and redirects.
- **FR-4 (Cross-source pre-ranking filter):**
  - Create `apps/worker/src/screening/prefilter.ts` that filters deduplicated candidates across `jobicy`, `himalayas`, and `greenhouse` using `workerConfig.prefilter` before `runDirectRanking`.
  - Emit `prefilteredCount` in `workerRuns/<runId>` and structured production logs.

## Non-functional requirements

- **NFR-1:** Large Greenhouse boards (`> 4 MiB` with `?content=true`, `< 1 MiB` without `?content=true`) complete well within `4 MiB` `maxFeedBodyBytes` and `512Mi` container RAM.
- **NFR-2:** Cross-source pre-filtering runs in-memory in `< 10 ms` for `2,800` candidates with zero extra Firestore reads or writes.
- **NFR-3:** 100% deterministic offline unit tests; `pnpm check` and `pnpm build` pass cleanly.

## Acceptance criteria

- **AC-1:** `workerJobConfigSchema`, `greenhouseFiltersSchema`, and `workerRunSummarySchema` validate the new optional filter fields and `prefilteredCount`, remain backward-compatible when omitted, and reject invalid/oversized keyword arrays.
- **AC-2:** `greenhouse-filter.ts` filters lightweight board entries by `departmentIncludeKeywords` (fail-open on missing/empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on missing/empty), and `titleExcludeKeywords`, including multi-location strings (e.g. `"Barcelona; Berlin, Germany"`).
- **AC-3:** Greenhouse two-step adapter fetches `/v1/boards/<token>/jobs` (without `?content=true`), filters before detail fetches, fetches `/v1/boards/<token>/jobs/<id>` only for surviving items, isolates single-job `404`/`5xx` failures without aborting the board, and normalizes descriptions identically to Phase 1.
- **AC-4:** `production-pipeline.ts` SSRF `isAllowedTarget` allows `/v1/boards/<configuredToken>/jobs` and `/v1/boards/<configuredToken>/jobs/<numericId>` and rejects unconfigured tokens, non-numeric IDs, other hosts, and redirects.
- **AC-5:** `screening/prefilter.ts` excludes matching roles (e.g., `Principal`, `Architect`, `Data Scientist, Enterprise Analytics`, `Lead RF Test & Integration Engineer`) across `jobicy`, `himalayas`, and `greenhouse` before `runDirectRanking`, preserves fail-open behavior on unknown locations, and records exact `prefilteredCount` in `workerRuns`.
- **AC-6:** `pnpm check` and `pnpm build` pass with zero regressions and zero real company lists or personal data in Git.

## Proposed subtask breakdown

1. **Slice 1 — Core contracts (`prefilter`, extended Greenhouse filters, `prefilteredCount`) & cross-source pre-ranking filter** (`AC-1`, `AC-5`):
   - Extend `packages/core` schemas + implement `apps/worker/src/screening/prefilter.ts` and wire into `production-pipeline.ts`.
2. **Slice 2 — Dedicated Greenhouse two-step strategy (`greenhouse-filter.ts`, lightweight list → detail fetch, SSRF detail path)** (`AC-2`, `AC-3`, `AC-4`, `AC-6`):
   - Implement `greenhouse-filter.ts`, update `greenhouse-wire.ts` / `greenhouse.ts` / `production-pipeline.ts`, and sync docs.

## Open questions

None — all three scope decisions were confirmed by the owner on 2026-12-30:

1. Re-enable `jobicy` and `himalayas` in Firestore `workerConfig/active` immediately (Done).
2. Drop pre-filtered vacancies before Gemini (`0` tokens, do not clutter Inbox, track `prefilteredCount` in `workerRuns`).
3. Store exclusion/inclusion keyword lists in Firestore `workerConfig/active` (editable without code deploys).

---

## Phase 2.1 Amendment (2026-12-31)

- **Status:** Approved (owner, 2026-12-31)
- **Trigger:** Live production validation of Phase 2 surfaced non-engineering Greenhouse vacancies (`Warehouse Operator`, `Payroll Team Lead`, `Paid Social Creative Strategy Lead`, `Growth Analyst`, `Team Lead Retail Brokerage & Custody Operations`, `Ad Technology Operations Specialist`) reaching `skip` in Gemini.

### Root causes identified

1. **Silent no-op on Greenhouse departments:** `GET /v1/boards/<token>/jobs` without `?content=true` omits the `departments` array in Greenhouse's Job Board API v1. Because `greenhouse-filter.ts` is fail-open on missing `departments`, `departmentIncludeKeywords` and `departmentExcludeKeywords` were effectively skipped on every live board.
2. **Blacklist-only filtering on company-wide ATS boards:** Maintaining only `titleExcludeKeywords` (`max(100)`) cannot cover all non-target professions on broad company boards when departments are missing or generic.
3. **Config drift between `workerConfig.prefilter` and Greenhouse index filters:** Keywords added only to `workerConfig.prefilter` ran after detail fetches and Firestore writes instead of dropping ineligible Greenhouse jobs at the index stage.

### Additional functional requirements

- **FR-5 (Greenhouse `/departments` lightweight index):** Fetch `GET https://boards-api.greenhouse.io/v1/boards/<token>/departments` in Step 1 instead of `/jobs`. Flatten `departments[].jobs`, deduplicate by positive integer `job.id`, merge all real department names per job, and treat `id: null` or `"No Department"` / blank department names as unassigned (preserving fail-open behavior for `departmentIncludeKeywords`). Update `isAllowedTarget` in `production-pipeline.ts` to allow `/v1/boards/<configuredToken>/departments` and `/v1/boards/<configuredToken>/jobs/<numericId>`.
- **FR-6 (Optional positive `titleIncludeKeywords` filter):** Add optional `titleIncludeKeywords` (`z.array(nonblankText(64)).max(64).optional()`) to `greenhouseFiltersSchema` and `workerPrefilterSchema`. When non-empty, keep only vacancies whose normalized title matches at least one token-boundary keyword (no-op when omitted or empty, preserving 100% backward compatibility).
- **FR-7 (Unified prefilter inheritance for Greenhouse):** Before running Greenhouse ingestion in `production-pipeline.ts`, merge `workerConfig.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`) into Greenhouse's effective index filters (deduplicated union) so global prefilter rules drop ineligible Greenhouse jobs before `GET /jobs/<id>` detail fetches and Firestore writes.

### Additional acceptance criteria

- **AC-7:** `greenhouseFiltersSchema` and `workerPrefilterSchema` accept optional `titleIncludeKeywords` (bounded to `64` non-blank entries of `<= 64` chars), remain backward-compatible when omitted, and reject invalid/oversized arrays.
- **AC-8:** Greenhouse Step 1 fetches `/v1/boards/<token>/departments`, flattens and deduplicates multi-department jobs while merging real department names, treats `"No Department"` / `id: null` as fail-open for `departmentIncludeKeywords`, and applies `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, and `titleExcludeKeywords` before detail fetches.
- **AC-9:** `prefilterCandidates` and `greenhouse-filter.ts` enforce `titleIncludeKeywords` with token-boundary-safe matching, and `production-pipeline.ts` merges `workerConfig.prefilter` into Greenhouse's effective index filters before ingestion while tightening `isAllowedTarget` to `/departments` and `/jobs/<numericId>`.
- **AC-10:** `pnpm check` and `pnpm build` pass with zero regressions and synchronized docs.

### Phase 2.1 complexity justification (KISS and YAGNI)

- **Combine `/departments` fix + `titleIncludeKeywords` + prefilter inheritance in one slice:** All three changes touch the same small filter and Greenhouse ingestion seam and jointly eliminate wasted detail fetches, Firestore writes, and Gemini quota; splitting them into separate PRs adds ceremony without reducing risk.
- **Use `/departments` instead of reverting to `/jobs?content=true`:** Preserves `< 1 MiB` lightweight index payloads for oversized boards while restoring real department metadata before detail fetches.
- **Keep `titleIncludeKeywords` optional and plain token-matched:** Avoids breaking existing configs and avoids regex/ReDoS complexity.
