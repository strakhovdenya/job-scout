# PRD: Curated Greenhouse Job Board Source (Phase 1)

- **Date:** 2026-12-30
- **Status:** Approved (owner, 2026-12-30)
- **Affected modules:** `packages/core`, `apps/worker`
- **Related epic or issue:** Source Expansion Phase 1 — follows [M0 Data Source Feasibility](m0-data-source-feasibility.md), [ADR-008](decisions/008.md), and Issue #70 production worker pipeline

## Goal

Expand JobScout's daily vacancy coverage for Germany, EU, and Ukraine-connected remote engineering roles by ingesting postings from an owner-curated allowlist of public Greenhouse Job Board API boards (`boards-api.greenhouse.io`), delivering direct employer application links (`employer_ats`) while staying strictly within GCP and Gemini Free Tier budgets.

## Context and project alignment

- Today, the production Cloud Run Job worker (`apps/worker/src/production-pipeline.ts`) ingests only `jobicy` and `himalayas` — two remote aggregators that return intermediary aggregator URLs and limited Germany/EU/Ukraine-connected employer coverage.
- [M0 Data Source Feasibility](m0-data-source-feasibility.md) verified that the Greenhouse Job Board API (`GET https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs?content=true`) is public, unauthenticated JSON returning full job descriptions, timestamps (`first_published`, `updated_at`), `departments`, `location`, `language`, and direct `absolute_url` employer links.
- Discovery on 2026-12-30 confirmed that shipping **only `greenhouse`** first (deferring `ashby` and other ATS/aggregators until real production yield is measured) delivers the highest signal-to-noise improvement with zero new npm dependencies, zero secrets, and a single fixed HTTPS host.
- Aligns with [architecture](architecture.md), [engineering standards](engineering-standards.md), and [ADR-008](decisions/008.md) (direct ranking with `reusedCount` caching).

## Dependencies

- Production Cloud Run Job worker entrypoint (`apps/worker/src/production-pipeline.ts`, `workerConfig/active`, `workerRuns/*`) — **Done** (Issue #70 / PR #71).
- ADR-008 direct ranking store (`screeningDirectRanks`, `screeningDailyQuota`, `reusedCount`) — **Done** (PR #62).
- Cross-source deduplication (`apps/worker/src/screening/deduplication.ts`) — **Done**.
- Owner-curated Greenhouse `board_token` allowlist populated manually in Firestore `workerConfig/active` before live activation — **Pending live activation** (not a code blocker; all tests use synthetic `.example` fixtures).

## User scenarios

1. **Daily automated ingestion across curated boards:** Cloud Scheduler triggers `job-scout-worker` (`1 vCPU / 512Mi`, `timeout = 2400s`). The worker reads `workerConfig/active`, ingests enabled sources (`jobicy`, `himalayas`, `greenhouse`), iterates sequentially over the owner's configured Greenhouse `boards` (up to 100), optionally filters out clearly non-engineering departments, deduplicates against `jobicy`/`himalayas`, and sends only new or changed vacancies to Gemini direct ranking.
2. **Direct employer link wins on cross-source duplicate:** A vacancy appears on both `himalayas` (aggregator link) and `greenhouse` (direct employer ATS link). Deduplication keeps the direct `employer_ats` record and records `alsoSeenOn: ['himalayas']` so provenance is preserved.
3. **Graceful handling of a migrated or broken company board:** One company in the owner's 70-board list migrates away from Greenhouse and returns HTTP `404` (or invalid JSON / oversized response). The worker records a board-level diagnostic and continues ingesting the remaining 69 boards without aborting the run.
4. **Owner updates target companies without redeploying:** Owner adds or removes `board_token` slugs in Firestore `workerConfig/active` under `sources.greenhouse.settings.filters.boards`; the next scheduled run picks up the change automatically with full Zod validation.

## In scope

- Extend `packages/core` ingestion contracts (`sourceKeySchema`, `sourcePolicySchema`, `sourceSettingsSchema`, `workerJobConfigSchema`) with a `greenhouse` source variant, strict `boardToken` validation, bounded budgets (supporting up to 100 curated boards), and an optional conservative `departmentIncludeKeywords` pre-filter.
- Implement an offline-tested `greenhouse` feed adapter (`apps/worker/src/ingestion/sources/greenhouse*.ts`) decoding Greenhouse v1 JSON responses, normalizing to `VacancyObservation` / `IngestedVacancy`, and iterating over configured `boards` through the existing feed pipeline with per-board fault isolation.
- Wire `greenhouse` into `apps/worker/src/ingestion/config.ts` and `apps/worker/src/production-pipeline.ts` (including strict SSRF host/path allowlisting for `boards-api.greenhouse.io`).
- Update cross-source deduplication (`apps/worker/src/screening/deduplication.ts`) to prefer `destination.kind === 'employer_ats'` over `'aggregator'` when content quality is comparable.
- Deterministic offline unit tests and synthetic fixtures (`.example` domains, zero real company lists or personal data).

## Out of scope

- Other ATS or aggregator sources (`ashby`, `lever`, `recruitee`, `smartrecruiters`, `personio`, `arbeitnow`, `dou`, `remotive`) — deferred until Greenhouse production yield is measured.
- Regional Greenhouse EU host (`boards-api.eu.greenhouse.io`) — deferred (YAGNI until a required board fails on the primary host).
- Automated company discovery, board-token enumeration, or committing real company allowlists to Git.
- Automated vacancy closure inference from board omission (`maxStatusAttempts: 0` in Phase 1).
- Changing `sourcePolicySchema.ai` from `z.literal('blocked')` (owner confirmed Option A / KISS to avoid churning legacy M2 policy tests).
- Changes to `apps/web`, `packages/agent`, `packages/firestore` schemas/indexes, or `infra/terraform`.

## Key invariants and variation points

- **Invariants:**
  - **Private personal scope:** `scope: 'private_local'`, `export: 'blocked'`, no public display, no raw vacancy datasets or real board lists in Git.
  - **SSRF & transport safety:** Single fixed HTTPS host `boards-api.greenhouse.io`, exact path `/v1/boards/<boardToken>/jobs` with `content=true`, `boardToken` restricted to `^[a-z0-9][a-z0-9_-]{0,63}$`, zero redirects followed, private/link-local IP blocking, per-response and per-run byte/time caps.
  - **Data fidelity & non-fabrication:**
    - `externalId` is `${boardToken}:${job.id}` (prevents numeric ID collisions across companies).
    - Greenhouse `language` maps to `postingLanguage`, never `requiredLanguages`.
    - `location.name` is preserved as `locationText` / `workLocation: { kind: 'wording', text }` without inferring German work authorization, remote eligibility, or contractual terms.
    - `absolute_url` maps to `application.destination = { kind: 'employer_ats', url }` (must be valid HTTPS); `applicationEmail` and `generalContactEmail` remain `null` unless explicitly evidenced (not guessed).
    - HTML-escaped `content` is normalized to untrusted plain text via existing `description.ts` utilities.
  - **Conservative pre-filter:** If `departmentIncludeKeywords` is configured and non-empty, keep a job if **any** department name matches case-insensitively **or** the job has no departments (`departments` missing/empty). Never filter by language, salary, or inferred location eligibility.
  - **Fault isolation:** One failing board (`404`, `5xx`, timeout, body-limit, invalid JSON) or one invalid job object must never abort the remaining boards or valid jobs in the same run.
  - **Zero new dependencies & zero Firestore composite indexes.**
- **Variation points:**
  - `boards` allowlist and optional `departmentIncludeKeywords` vary via Firestore `workerConfig/active` without code changes.
  - HTTP transport, DNS lookup, clock, and sleep are injected via existing `FeedSourceAdapter` / `createHttpAttempt` seams for deterministic offline testing.

## Input examples and sources

- **HTTP payload (synthetic Greenhouse v1 fixture):**
  ```json
  {
    "jobs": [
      {
        "id": 10042,
        "internal_job_id": 5001,
        "title": "Senior Backend Engineer (TypeScript)",
        "company_name": "Acme Cloud GmbH",
        "location": { "name": "Berlin, Germany (Hybrid)" },
        "absolute_url": "https://boards.greenhouse.io/acmecloud/jobs/10042",
        "content": "&lt;p&gt;Build Node.js and TypeScript services.&lt;/p&gt;",
        "departments": [{ "id": 1, "name": "Engineering" }],
        "language": "en",
        "first_published": "2026-12-20T09:00:00-05:00",
        "updated_at": "2026-12-28T14:30:00-05:00"
      }
    ],
    "meta": { "total": 1 }
  }
  ```
- **Firestore configuration (`workerConfig/active` -> `sources.greenhouse`):**
  - `enabled: true`
  - `policy`: official Greenhouse docs/legal references (`docs.greenhouse.io`, `www.greenhouse.com`), `verifiedOn`, non-expired `validUntil`, `scope: 'private_local'`, `retention: 'greenhouse_curated'`, `collect/status/store/display/measure: 'allowed'`, `export: 'blocked'`, `ai: 'blocked'`.
  - `settings.filters`: `{ boards: ['acmecloud'], departmentIncludeKeywords: ['engineering', 'software', 'tech', 'platform', 'data', 'ai'] }`.
  - `settings.budgets`: bounded `maxBoards` (1..100), `maxRecords` (1..2500), `maxFeedBodyBytes` (<= 4 MiB), `maxFeedBytes` (<= 64 MiB), `minRequestSpacingMs` (>= 1000), `attemptTimeoutMs` (<= 15000), `feedElapsedMs` (<= 300000), `maxRetries: 1`.

## Priority order and trade-offs

`Security & SSRF isolation > Correctness & data fidelity > Free-Tier cost control > Fault tolerance across boards > Breadth of coverage`

- **Permitted trade-offs:**
  - Sequential board fetching with `>= 1s` spacing (slower than parallel, but trivial, polite to Greenhouse, and still < 3 minutes for 100 boards).
  - Optional conservative department keyword filtering to protect Firestore write and Gemini RPD budgets from non-engineering roles (Sales, Legal, HR, Finance).
  - Keeping `sourcePolicySchema.ai = 'blocked'` for now rather than refactoring legacy M2 policy contracts.
- **Forbidden trade-offs:**
  - Wildcard host allowlists, redirect following, or fetching URLs embedded in vacancy descriptions.
  - Guessing remote/Germany eligibility or required languages from `location.name` or `language`.
  - Storing real employer lists, real vacancy payloads, or personal/recruiter contacts in Git.

## Complexity justification (KISS and YAGNI)

- **Single `SourceKey: 'greenhouse'` with `filters.boards[]`:** Avoids exploding `SourceKey` into 70+ enum values and reuses the existing `FeedSourceAdapter` page-cursor loop (`page = boardIndex + 1`).
- **Per-board fault isolation:** Concrete need — with ~72 curated boards, occasional company ATS migrations (`404`) or temporary `5xx` are guaranteed in production; failing the entire source would break daily ingestion.
- **Optional `departmentIncludeKeywords` with fail-open on missing department:** Concrete need — enterprise Greenhouse boards contain 60–80% non-engineering roles that would waste Gemini daily quota; a simple substring list is trivial to test and preserves unknown departments.
- **Deferred (YAGNI):** `boards-api.eu.greenhouse.io` multi-host routing, automated closure inference via multi-run board diffing, Ashby/Lever adapters, and `policy.ai` schema migration.

## Technical constraints

- Strict TypeScript, ESM, `erasableSyntaxOnly`, `.ts` relative imports, Zod validation at every external boundary, `pnpm lint:architecture` clean.
- Zero new npm dependencies; use built-in `URL`, `JSON.parse`, and existing HTML-to-text normalizer (`apps/worker/src/ingestion/description.ts`).
- Must run comfortably within Cloud Run Job (`1 vCPU / 512Mi`, `timeout = 2400s`), Firestore Always Free (`50k` reads/day, `20k` writes/day, `1 GiB` storage, zero composite indexes, no TTL), and Gemini Free Tier daily request budget (`aiBudget.maxRequestsPerRun`).

## Functional requirements

- **FR-1 (Core contracts):** Add `'greenhouse'` to `sourceKeySchema`, official Greenhouse reference validation and `'greenhouse_curated'` retention to `sourcePolicySchema`, `greenhouse` branch (filters + budgets) to `sourceSettingsSchema`, and optional `greenhouse` entry to `workerSourcesSchema` in `workerJobConfigSchema`.
- **FR-2 (Board iteration & request shaping):** Fetch each configured `boardToken` sequentially via `GET https://boards-api.greenhouse.io/v1/boards/${boardToken}/jobs?content=true`, enforcing `minRequestSpacingMs`, `attemptTimeoutMs`, `maxFeedBodyBytes`, `maxFeedBytes`, `maxRecords`, and `feedElapsedMs`.
- **FR-3 (Per-board fault isolation):** When an individual board returns HTTP `404` or another bounded transport/decode/body-limit error, record a safe non-sensitive diagnostic (board token + error class) and continue to the next board; mark the source pass failed only if **zero** boards succeeded or the run is aborted/timed out.
- **FR-4 (Item validation & normalization):** Validate each job item individually with Zod (quarantine invalid items without failing the board). Map `externalId = "${boardToken}:${job.id}"`, `company_name` (fallback to `boardToken` only if `company_name` is missing/blank), `title`, normalized `content` text, `location.name` (verbatim wording), `language` -> `postingLanguage`, `first_published` -> `sourcePublishedAt`, `updated_at` -> `sourceUpdatedAt`, and `absolute_url` -> `employer_ats` destination.
- **FR-5 (Optional conservative department filter):** When `filters.departmentIncludeKeywords` is provided and non-empty, retain a job if its `departments` array is missing/empty **or** any department `name` contains at least one keyword (case-insensitive). Count filtered-out items in diagnostics without treating them as errors.
- **FR-6 (Production pipeline & SSRF guard):** Include `'greenhouse'` in `production-pipeline.ts` `SOURCE_ORDER` and restrict `isAllowedTarget` to `https://boards-api.greenhouse.io/v1/boards/<configuredBoardToken>/jobs` (rejecting any other host, path, or unconfigured board token).
- **FR-7 (Cross-source deduplication preference):** When `deduplicateByVacancy` matches two records across different sources, prefer `destination.kind === 'employer_ats'` over `'aggregator'` (unless the aggregator record has strictly better structured location coverage and substantially longer description) while preserving `alsoSeenOn`.

## Non-functional requirements

- **NFR-1 (Runtime & memory):** Processing up to 100 boards (1–4 MiB per response, <= 64 MiB total) must complete within `<= 300_000 ms` (`feedElapsedMs`) and keep peak memory well within the `512Mi` Cloud Run Job container limit by decoding one board response at a time.
- **NFR-2 (Free-Tier cost):** Daily ingestion of ~70–80 boards must consume `< 1%` of monthly Cloud Run Jobs Free Tier (`240,000` vCPU-s), `< 2%` of daily Firestore Free Tier writes (`20,000`/day, skipping unchanged `contentHash`), and respect `aiBudget.maxRequestsPerRun` via ADR-008 `reusedCount`.
- **NFR-3 (Security & privacy):** Zero SSRF bypasses (tested with redirect, private IP, unconfigured board token, and path-traversal attempts); zero secrets, real board lists, or raw descriptions in logs, `workerRuns`, or Git.
- **NFR-4 (Determinism):** All unit tests run 100% offline with injected fake transport, fake clock, and synthetic `.example` fixtures.

## Acceptance criteria

- **AC-1:** `workerJobConfigSchema` and `sourceSettingsSchema` accept valid `greenhouse` configurations (1..100 unique `boardToken`s, optional `departmentIncludeKeywords`, consistent budgets, official Greenhouse policy references) and reject invalid board tokens (uppercase, `/`, `..`, spaces), duplicate tokens, non-official policy URLs, or inconsistent budgets.
- **AC-2:** `greenhouse` wire decoder validates valid Greenhouse v1 payloads, decodes HTML-escaped `content` into plain text, and isolates malformed individual job records without failing valid records on the same board.
- **AC-3:** Normalizer produces `externalId = "${boardToken}:${job.id}"`, maps `absolute_url` to `employer_ats`, maps `language` to `postingLanguage` (leaving `requiredLanguages` unknown), preserves `location.name` verbatim without guessing eligibility, and keeps emails `null`.
- **AC-4:** Optional `departmentIncludeKeywords` excludes non-matching departments (e.g. `Sales`, `Legal`) while retaining matching departments (e.g. `Engineering`) **and** retaining jobs with empty/missing `departments`.
- **AC-5:** Multi-board iteration fetches configured boards sequentially with spacing, stops on `maxRecords` or `feedElapsedMs`, and continues past a `404` / `5xx` / invalid-JSON board without dropping results from healthy boards (failing the source only when zero boards succeed).
- **AC-6:** `production-pipeline.ts` SSRF `isAllowedTarget` allows only `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs` and rejects unconfigured tokens, other hosts, and redirects.
- **AC-7:** `deduplicateByVacancy` merges a `greenhouse` + `himalayas`/`jobicy` duplicate, selects the `employer_ats` record as winner at comparable quality, and records the losing source in `alsoSeenOn`.
- **AC-8:** `pnpm check` and `pnpm build` pass with zero lint, architecture, typecheck, or test regressions; zero real company lists or personal data exist in Git.

## Test requirement sketch

- **Automated offline unit tests (`packages/core`, `apps/worker`):**
  - Contract validation tests for `source-settings.test.ts` and `worker-config.test.ts` (valid/invalid tokens, budgets, policy URLs, `departmentIncludeKeywords`).
  - `greenhouse-feed.test.ts`: multi-board pagination, HTML-escaped content normalization, item-level quarantine, department filter (match / mismatch / empty departments), per-board `404` / `5xx` fault isolation, `maxRecords` cap, and zero-healthy-boards failure.
  - `production-pipeline` tests: `greenhouse` SSRF `isAllowedTarget` boundaries and end-to-end offline pipeline run combining `jobicy` + `greenhouse`.
  - `deduplication.test.ts`: `employer_ats` preference over `aggregator` + `alsoSeenOn` preservation.
- **Separate manual owner check (after merge, outside CI):**
  - Update Firestore `workerConfig/active` with owner's curated `boards` list, run one bounded live worker execution, verify `workerRuns/<runId>` counts and check which tokens returned `404` or empty lists so the owner can prune migrated boards.

## Edge cases and failure scenarios

- **Board migrated to another ATS (`HTTP 404`):** Logged as board-level diagnostic; remaining boards continue normally.
- **Empty board (`{ "jobs": [] }`):** Treated as a valid `0`-item response (not an error); proceeds to next board.
- **Oversized board response (`> maxFeedBodyBytes`):** Rejected by `createHttpAttempt` body limit; isolated to that board so other boards still run.
- **Missing `company_name` in job object:** Fallback to `boardToken` rather than rejecting an otherwise valid vacancy.
- **Invalid or non-HTTPS `absolute_url`:** Job item quarantined/rejected by item Zod validation.
- **Duplicate `boardToken` in config:** Rejected at config validation time (`AC-1`).
- **SIGTERM (`143`) mid-iteration:** `AbortSignal` stops before the next board request, releases locks, persists interrupted `workerRuns` summary, and exits `143`.

## Open questions

None — all five discovery decisions were confirmed by the owner on 2026-12-30:

1. Ship `greenhouse` alone to production first (defer `ashby` and others).
2. Private personal use only (`private_local`); residual MSA risk accepted by owner.
3. Curated `boards` allowlist stored in Firestore `workerConfig/active` (never in Git).
4. Optional conservative `departmentIncludeKeywords` filter included (fail-open on empty department).
5. Keep `sourcePolicySchema.ai` unchanged (`'blocked'`) per Option A.

## Documentation to update

- `docs/architecture.md` (mention `greenhouse` alongside `jobicy`/`himalayas` in production worker ingestion).
- `docs/local-development.md` (document synthetic Greenhouse fixture testing; no real company tokens).
- `docs/roadmap.md` (record approved Greenhouse Phase 1 PRD / status when approved).

## Proposed subtask breakdown

Each slice follows the independent two-session workflow (`test-engineer` → frozen baseline → `implementation-engineer`):

1. **Slice 1 — Core contracts & worker config for `greenhouse`** (`AC-1`):
   - Extend `packages/core` (`attempt.ts`, `source-settings.ts`, `worker-config.ts`) and `apps/worker/src/ingestion/config.ts`.
2. **Slice 2 — Offline `greenhouse` adapter, wire decoder, normalizer & production pipeline wiring** (`AC-2`, `AC-3`, `AC-4`, `AC-5`, `AC-6`):
   - Add `apps/worker/src/ingestion/sources/greenhouse-wire.ts`, `greenhouse-vacancy.ts`, `greenhouse.ts`, synthetic fixtures, and wire into `run-feed.ts` / `production-pipeline.ts` with per-board fault isolation and SSRF guard.
3. **Slice 3 — Cross-source deduplication preference (`employer_ats`) & docs sync** (`AC-7`, `AC-8`):
   - Prefer `employer_ats` in `apps/worker/src/screening/deduplication.ts` + update `docs/architecture.md` and `docs/local-development.md`.
