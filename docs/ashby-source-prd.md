# PRD: Curated Ashby Job Board Source

- **Date:** 2026-12-31
- **Status:** Approved (owner, 2026-12-31 — Revision 1)
- **Affected modules:** `packages/core`, `packages/firestore`, `apps/worker`
- **Related epic or issue:** Source Expansion Phase 3 — follows [M0 Data Source Feasibility](m0-data-source-feasibility.md), [Greenhouse Phase 1 PRD](greenhouse-source-prd.md), [Greenhouse Phase 2 PRD](greenhouse-phase2-prefilter-prd.md), and [ADR-008](decisions/008.md)

## Goal

Expand JobScout's daily vacancy coverage for Germany, EU, and international remote engineering and applied-AI roles by ingesting postings from an owner-curated allowlist of public Ashby Job Posting API boards (`api.ashbyhq.com`), delivering direct employer application links (`employer_ats`) with pre-ingestion filtering while staying strictly within GCP and Gemini Free Tier budgets.

## Context and project alignment

- Today, the production Cloud Run Job worker (`apps/worker/src/production-pipeline.ts`) ingests `jobicy`, `himalayas`, and `greenhouse`.
- [M0 Data Source Feasibility](m0-data-source-feasibility.md) verified that the Ashby public Job Posting API (`GET https://api.ashbyhq.com/posting-api/job-board/{boardName}`) is unauthenticated JSON returning full job postings in a single request per board, including `id`, `title`, `department`, `team`, `employmentType`, `location`, `secondaryLocations`, `publishedAt`, `isListed`, `isRemote`, `workplaceType`, `jobUrl`, `applyUrl`, `descriptionPlain`, and `descriptionHtml` (measured on `n8n`: 77 listed records, 1.8 MiB, 71 `workplaceType=Remote`, 44 Germany-associated location hints).
- Unlike Greenhouse (which required a two-step `/departments` → `/jobs/<id>` strategy in Phase 2), Ashby returns all metadata and descriptions in one board response. Applying the same token-boundary-safe index filter and `workerConfig.prefilter` inheritance **before** normalization and Firestore persistence keeps storage writes and Gemini ranking quota bounded without needing a second HTTP round-trip.
- Aligns with [architecture](architecture.md), [engineering standards](engineering-standards.md), and [ADR-008](decisions/008.md) (direct ranking with `reusedCount` caching and cross-source `employer_ats` deduplication preference).

## Dependencies

- Production Cloud Run Job worker entrypoint (`apps/worker/src/production-pipeline.ts`, `workerConfig/active`, `workerRuns/*`) — **Done** (Issue #70 / PR #71).
- Cross-source `employer_ats` deduplication preference (`apps/worker/src/screening/deduplication.ts`) — **Done** (Greenhouse Phase 1 Slice 3).
- Cross-source `workerConfig.prefilter` and token-boundary-safe keyword matching (`apps/worker/src/screening/prefilter.ts`, `apps/worker/src/ingestion/sources/greenhouse-filter.ts`) — **Done** (Greenhouse Phase 2 & 2.1).
- Owner-curated Ashby `boardName` allowlist populated manually in Firestore `workerConfig/active` before live activation — **Pending live activation** (not a code blocker; all repository tests use synthetic `.example` fixtures).

## User scenarios

1. **Daily automated ingestion across curated Ashby boards:** Cloud Scheduler triggers `job-scout-worker` (`1 vCPU / 512Mi`, `timeout = 2400s`). The worker reads `workerConfig/active`, ingests enabled permitted sources (`jobicy`, `himalayas`, `greenhouse`, `ashby`), iterates sequentially over the owner's configured Ashby `boards` (up to 100), excludes unlisted postings (`isListed === false`), applies board-level and inherited `workerConfig.prefilter` keyword filters before persistence, deduplicates against aggregator sources, and sends only new or changed vacancies to Gemini direct ranking.
2. **Direct employer link wins on cross-source duplicate:** A vacancy appears on both `himalayas` (aggregator link) and `ashby` (direct employer ATS link). Deduplication keeps the direct `employer_ats` record (when description is present) and preserves `alsoSeenOn: ['himalayas']`.
3. **Multi-location Ashby role retained via `secondaryLocations`:** A role lists primary `location: "Remote - US"` and `secondaryLocations: [{ location: "Berlin, Germany" }]`. Both location strings are preserved in `locationText` and evaluated against `locationIncludeKeywords`, so the Germany-associated role is not silently dropped.
4. **Graceful handling of a migrated or broken company board:** One company in the owner's curated list migrates away from Ashby and returns HTTP `404` (or `5xx`, timeout, oversized response, or invalid JSON). The worker records a board-level skip and continues ingesting the remaining boards without aborting the run.
5. **Owner updates target companies without redeploying:** Owner adds or removes `boardName` entries in Firestore `workerConfig/active` under `sources.ashby.settings.filters.boards`; the next scheduled run picks up the change automatically with full Zod validation.

## In scope

- **Core contracts (`packages/core`):**
  - Extend `sourceKeySchema` with `'ashby'`.
  - Add `'ashby_curated'` retention policy and official Ashby reference/attribution host validation (`developers.ashbyhq.com`, `www.ashbyhq.com`, `ashbyhq.com`, `jobs.ashbyhq.com`, `api.ashbyhq.com`) while keeping `scope: 'private_local'`, `export: 'blocked'`, and `ai: 'blocked'`.
  - Define `ashbyBoardNameSchema`, `ashbyFiltersSchema` (unique validated `boards` array plus optional `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`), `ashbyBudgetsSchema` (`maxPages <= 100`, `maxRecords <= 2_500`, `maxStatusAttempts: 0`, `maxFeedBodyBytes <= 8 MiB`, `maxFeedBytes <= 64 MiB`, `minRequestSpacingMs >= 1_000`, `maxRetries: 1`), and the `'ashby'` variant in `sourceSettingsSchema` and `workerJobConfigSchema.sources`.
- **Firestore compatibility (`packages/firestore`):**
  - Register `'ashby'` in ingestion `SOURCES` and `MAX_RECORDS` (`2_800`).
  - Reject `phase: 'status'` for `'ashby'` (mirroring `'himalayas'` and `'greenhouse'`).
  - Default missing `retainedCounts.ashby` to `0` and `deletionGaps.ashby` to `false` when reading pre-existing `ingestionControl/worker` documents so existing Firestore datasets require no manual migration.
- **Worker adapter & pipeline wiring (`apps/worker`):**
  - Implement an offline-tested `ashby` feed adapter (`apps/worker/src/ingestion/sources/ashby*.ts`) reusing the sequential `FeedSourceAdapter` page cursor (1 page = 1 board) with per-board fault isolation.
  - Filter out unlisted postings (`isListed === false`) before keyword filtering and normalization.
  - Apply token-boundary-safe pre-ingestion filtering (`department`/`team`, primary + `secondaryLocations`, `title`) with fail-open behavior on missing department/location, inheriting `workerConfig.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`) as a deduplicated union just like Greenhouse.
  - Normalize Ashby job records to `VacancyObservation` using `descriptionPlain` when present and non-blank (falling back to sanitized `descriptionHtml`), preserving `location` + `secondaryLocations` + `workplaceType` without inferring remote/Germany contractual eligibility, and mapping `externalId` to `${boardName}:${job.id}`.
  - Wire `'ashby'` into `apps/worker/src/ingestion/config.ts`, `apps/worker/src/ingestion/run-feed.ts`, and `apps/worker/src/production-pipeline.ts` with strict SSRF host/path allowlisting (`https://api.ashbyhq.com/posting-api/job-board/<configuredBoardName>`, redirects disabled).
  - Deterministic offline unit tests and synthetic fixtures (`.example` domains, zero real company lists or personal data).

## Out of scope

- Other ATS or aggregator sources (`lever`, `recruitee`, `smartrecruiters`, `personio`, `arbeitnow`, `dou`, `remotive`).
- Ashby `includeCompensation=true` query parameter or structured compensation parsing (deferred — YAGNI for preliminary triage).
- Automated company discovery, board-name enumeration, or committing real company allowlists to Git.
- Automated vacancy closure inference from board omission (`maxStatusAttempts: 0`).
- Changing `sourcePolicySchema.ai` from `z.literal('blocked')`.
- Changes to `apps/web`, `packages/agent`, Firestore composite indexes, or `infra/terraform`.

## Key invariants and variation points

- **Invariants:**
  - **Private personal scope:** `scope: 'private_local'`, `export: 'blocked'`, no public display, no raw vacancy datasets or real board lists in Git.
  - **SSRF & transport safety:** Single fixed HTTPS host `api.ashbyhq.com`, exact path `/posting-api/job-board/<configuredBoardName>` with no query string, `boardName` validated to single path segment (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, rejecting `..`), zero redirects followed, private/link-local IP blocking, per-response and per-run byte/time caps.
  - **Unlisted job exclusion:** Jobs where `isListed === false` are never ingested or persisted.
  - **Data fidelity & non-fabrication:**
    - `externalId` is `${boardName}:${job.id}` (prevents ID collisions across companies).
    - `isRemote` and `workplaceType` are never converted into an assertion of Germany remote or contractual eligibility; `location`, `secondaryLocations`, and `workplaceType` are preserved as source wording (`locationText` / `workLocation: { kind: 'wording', text }`).
    - `postingLanguage` remains `{ kind: 'unknown' }` (Ashby's public job board schema does not provide a language field); prose language is never treated as required candidate language.
    - `jobUrl` (fallback `applyUrl` if `jobUrl` is absent) maps to `application.destination = { kind: 'employer_ats', url }` (must be valid HTTPS); `applicationEmail` and `generalContactEmail` remain `null`.
    - `descriptionPlain` (or normalized `descriptionHtml`) is treated as untrusted text and bounded by existing description size limits.
  - **Conservative pre-filter:** Token-boundary-safe normalized matching (no user regex/ReDoS); fail-open when department/team or location is missing/blank; never filter by language, salary, or inferred legal eligibility.
  - **Fault isolation:** One failing board (`404`, `5xx`, timeout, body-limit, invalid JSON) or one malformed job item never aborts remaining boards or valid jobs in the same run.
  - **Backward compatibility:** Existing `ingestionControl/worker` and `workerConfig/active` documents without `ashby` continue to validate and operate seamlessly.
  - **Zero new dependencies & zero Firestore composite indexes.**
- **Variation points:**
  - `boards` allowlist, board-level keyword filters, and global `workerConfig.prefilter` vary via Firestore `workerConfig/active` without code changes.
  - HTTP transport, DNS lookup, clock, and sleep are injected via existing `FeedSourceAdapter` / `createHttpAttempt` seams for deterministic offline testing.

## Input examples and sources

- **HTTP payload (synthetic Ashby v1 fixture, `GET https://api.ashbyhq.com/posting-api/job-board/acme-cloud`):**
  ```json
  {
    "apiVersion": "1",
    "jobs": [
      {
        "id": "8f3c2d10-4b7a-4e91-9a12-123456789abc",
        "title": "Senior Backend Engineer (TypeScript)",
        "department": "Engineering",
        "team": "Platform",
        "employmentType": "FullTime",
        "location": "Berlin, Germany",
        "secondaryLocations": [{ "location": "Remote - Europe" }],
        "publishedAt": "2026-12-28T10:15:00.000+00:00",
        "isListed": true,
        "isRemote": true,
        "workplaceType": "Remote",
        "jobUrl": "https://jobs.ashbyhq.com/acme-cloud/8f3c2d10-4b7a-4e91-9a12-123456789abc",
        "applyUrl": "https://jobs.ashbyhq.com/acme-cloud/8f3c2d10-4b7a-4e91-9a12-123456789abc/application",
        "descriptionPlain": "Build TypeScript and Node.js backend services.",
        "descriptionHtml": "<p>Build TypeScript and Node.js backend services.</p>"
      }
    ]
  }
  ```
- **Firestore configuration (`workerConfig/active` → `sources.ashby`):**
  - `enabled: true`
  - `policy`: official Ashby references (`developers.ashbyhq.com`, `www.ashbyhq.com`), `verifiedOn`, non-expired `validUntil`, `scope: 'private_local'`, `retention: 'ashby_curated'`, `collect/status/store/display/measure: 'allowed'`, `export: 'blocked'`, `ai: 'blocked'`.
  - `settings`: `hostname: 'api.ashbyhq.com'`, `feedEndpoint: 'https://api.ashbyhq.com/posting-api/job-board'`, `filters: { boards: ['acme-cloud'], departmentIncludeKeywords: ['engineering', 'platform', 'ai'] }`, bounded `budgets`.

## Priority order and trade-offs

`Security & SSRF isolation > Correctness & data fidelity > Free-Tier cost control > Fault tolerance across boards > Breadth of coverage`

- **Permitted trade-offs:**
  - Sequential board fetching with `>= 1s` spacing (simple, polite to Ashby, < 3 minutes for 100 boards).
  - Pre-ingestion keyword filtering (board-level + inherited `workerConfig.prefilter`) to prevent non-engineering or non-target roles from consuming Firestore writes and Gemini RPD quota.
  - Using `boardName` as fallback `employerName` when the Ashby payload does not include an explicit company display name.
  - Reusing the existing token-boundary-safe keyword matcher rather than introducing a second filter engine.
- **Forbidden trade-offs:**
  - Wildcard host allowlists, redirect following, or fetching URLs embedded in vacancy descriptions.
  - Ingesting `isListed: false` postings.
  - Guessing Germany remote/contractual eligibility from `isRemote: true` or `workplaceType: "Remote"`.
  - Storing real employer lists, real vacancy payloads, or personal/recruiter contacts in Git.

## Technical constraints

- Strict TypeScript, ESM, `erasableSyntaxOnly`, `.ts` relative imports, Zod validation at every external boundary, `pnpm lint:architecture` clean.
- Zero new npm dependencies; reuse built-in `URL`, `JSON.parse`, and existing HTML-to-text normalizer (`apps/worker/src/ingestion/description.ts`).
- Offline-only deterministic unit and emulator integration tests; zero live network calls in tests or CI.

## Complexity justification (KISS and YAGNI)

- **Single `SourceKey: 'ashby'` with `filters.boards[]`:** Reuses the proven `FeedSourceAdapter` page-cursor pattern (`page = boardIndex + 1`) instead of multiplying source enum values.
- **Single-step board fetch (no two-step detail fetch):** Unlike Greenhouse, Ashby's `/posting-api/job-board/<boardName>` endpoint already includes full descriptions and metadata in one call; adding a detail-fetch stage would be pure unnecessary complexity (YAGNI).
- **Per-board fault isolation:** Concrete operational need — curated employer lists inevitably experience ATS migrations (`404`) or transient `5xx` errors; isolating failures per board prevents one company from breaking daily ingestion.
- **Shared `workerConfig.prefilter` inheritance:** Concrete cost need — large Ashby boards include 60–80% non-engineering roles; filtering before Firestore write protects Free Tier write budgets and Gemini RPD without duplicating config in two places.
- **Deferred (YAGNI):** `includeCompensation=true` parsing, automated closure inference via board diffing, multi-provider board discovery, and `policy.ai` schema migration.

## Functional requirements

- **FR-01 (Core schema & policy):** `packages/core` accepts `'ashby'` in `sourceKeySchema`, `sourcePolicySchema` (with `retention: 'ashby_curated'` and official Ashby hosts), `sourceSettingsSchema`, and `workerJobConfigSchema.sources` (allowing `ashby` alone or alongside other sources to satisfy the at-least-one-enabled rule).
- **FR-02 (Firestore compatibility):** `packages/firestore` persists `'ashby'` ingestion runs, source health, and vacancies, rejects `phase: 'status'` for `'ashby'`, and defaults missing `retainedCounts.ashby` (`0`) and `deletionGaps.ashby` (`false`) on legacy `ingestionControl/worker` reads.
- **FR-03 (Board iteration & SSRF boundary):** Worker fetches `https://api.ashbyhq.com/posting-api/job-board/<boardName>` sequentially for each configured board; `isAllowedTarget` allows only `api.ashbyhq.com` with an exact configured board path and no query string or redirects.
- **FR-04 (Unlisted exclusion & pre-ingestion filter):** Adapter drops `isListed === false` jobs and evaluates board-level filters merged with `workerConfig.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`) using token-boundary-safe matching before normalization.
- **FR-05 (Normalization & fidelity):** Adapter normalizes surviving jobs into `VacancyObservation` with `externalId = "${boardName}:${job.id}"`, `application.destination.kind = 'employer_ats'`, `descriptionPlain` (or sanitized `descriptionHtml`), combined `location` + `secondaryLocations` wording, `publishedAt` timestamp validation, and per-item diagnostics without crashing the board on malformed items.
- **FR-06 (Per-board fault isolation):** Board-level `404`, `5xx`, timeout, body-limit, invalid media type, or invalid envelope skips only that board and advances to the next board cursor while fatal/control errors still abort.
- **FR-07 (Deduplication compatibility):** Ingested Ashby vacancies with descriptions participate in cross-source deduplication as `employer_ats`, winning over equivalent `'aggregator'` listings while preserving `alsoSeenOn`.

## Non-functional requirements

- **NFR-01 (Budget bounds):** `maxPages <= 100`, `maxRecords <= 2_500`, `maxFeedBodyBytes <= 8 MiB` (8,388,608 bytes), `maxFeedBytes <= 64 MiB`, `attemptTimeoutMs <= 15_000 ms`, `feedElapsedMs <= 300_000 ms`, `maxElapsedMs <= 360_000 ms`, `minRequestSpacingMs >= 1_000 ms`, `maxRetries === 1`.
- **NFR-02 (Security):** Strict SSRF host/path allowlist, zero redirects, `boardName` rejects path traversal (`..`, `/`, `\`, `?`, `#`), untrusted HTML/text sanitized via existing description normalizer, zero secrets or real board lists in Git.
- **NFR-03 (Dependencies & indexes):** Zero new npm packages; zero new Firestore composite indexes.
- **NFR-04 (Determinism):** 100% of unit and integration tests run offline with injected clocks, DNS, and HTTP transport.

## Acceptance criteria

- **AC-01:** `sourceSettingsSchema`, `sourcePolicySchema`, and `workerJobConfigSchema` accept valid `'ashby'` configs and reject duplicate board names, invalid board names (e.g. `../etc`, spaces, empty), non-official policy references, wrong retention values, and out-of-range budgets.
- **AC-02:** `packages/firestore` accepts `'ashby'` feed runs, rejects `'ashby'` status attempts, and reads pre-existing `ingestionControl/worker` documents missing `ashby` fields without error (defaulting `retainedCounts.ashby = 0`, `deletionGaps.ashby = false`).
- **AC-03:** `readAshbyPage` iterates configured boards sequentially via page cursors, filters out `isListed === false` jobs, applies merged `department`/`team`, `location`+`secondaryLocations`, and `title` keyword filters (fail-open on missing department/location), and normalizes valid jobs with `externalId = "${boardName}:${job.id}"` and `employer_ats` destination.
- **AC-04:** `readAshbyPage` prefers non-blank `descriptionPlain`, falls back to normalized `descriptionHtml` when `descriptionPlain` is absent/blank, and marks `description_missing` when neither is present.
- **AC-05:** Per-board failures (`404`, `5xx`, timeout, `body_limit`, invalid JSON) return `ok: true` with `skippedBoardError` and advance to the next board; malformed individual job records produce per-item diagnostics without discarding valid sibling jobs.
- **AC-06:** `isAllowedTarget` in `production-pipeline.ts` permits only `https://api.ashbyhq.com/posting-api/job-board/<configuredBoardName>` with no query string and rejects unconfigured boards, extra path segments, query parameters, or other hosts; `production-pipeline.ts` merges `workerConfig.prefilter` into Ashby filters.
- **AC-07:** Cross-source deduplication prefers an Ashby `employer_ats` record with a description over a duplicate aggregator record and records `alsoSeenOn`.

## Test requirement sketch

- **Core unit tests (`packages/core`):** Schema validation for `ashbyBoardNameSchema`, `ashbyFiltersSchema`, `ashbyBudgetsSchema`, `sourcePolicySchema`, `sourceSettingsSchema`, and `workerJobConfigSchema`.
- **Firestore unit/integration tests (`packages/firestore`):** Legacy `ingestionControl/worker` backward-compatibility read, `phase: 'status'` rejection for `'ashby'`, and persistence of `'ashby'` observations.
- **Worker unit tests (`apps/worker`):**
  - `ashby-feed.test.ts`: multi-board pagination, `isListed: false` exclusion, `department`/`team`/`secondaryLocations`/`title` filtering + fail-open behavior, `descriptionPlain` vs `descriptionHtml` fallback, `externalId` format, malformed item isolation, and per-board fault isolation.
  - `production-pipeline.test.ts`: `ashby` source wiring, `workerConfig.prefilter` inheritance, and `isAllowedTarget` SSRF allow/deny matrix.
  - `deduplication.test.ts`: `ashby` (`employer_ats`) preference over aggregator with `alsoSeenOn`.
- **Manual owner verification (separate, non-gated):** Live test against owner-curated Ashby boards in Firestore `workerConfig/active` after merge.

## Edge cases and failure scenarios

- **Unlisted jobs (`isListed: false`):** Must be dropped before filtering/normalization; if `isListed` is omitted by a board, treat conservatively as listed only if explicitly `true` or `undefined`? (Specify: drop whenever `isListed === false`; if `isListed` is non-boolean/missing, record `invalid_optional_field` or treat as listed unless `false` — confirm in technical plan).
- **Large board response (> `maxFeedBodyBytes`):** Fails with `body_limit` and skips only that board via per-board fault isolation.
- **Mixed-case or dot-containing `boardName` (e.g. `Linear`, `acme.io`):** Validated by `ashbyBoardNameSchema` while forbidding `..` traversal and path separators; `externalId` preserves exact `boardName`.
- **Missing `location` but present `secondaryLocations` (or vice versa):** Combined non-blank location strings are deduplicated and joined for `locationText` and `locationIncludeKeywords` matching.
- **Missing `descriptionPlain`, present `descriptionHtml`:** Falls back to `normalizeDescription(descriptionHtml)` with HTML sanitization.
- **Board returns `{ jobs: [] }`:** Valid empty page; advances cleanly to next board without error.
- **Fatal/control error (e.g. `deadline_exceeded`, `aborted`):** Not in `ISOLATED_ERRORS`; aborts the pass immediately.

## Open questions

All open questions were resolved by owner approval on 2026-12-31:

1. **Primary application URL (`jobUrl` vs `applyUrl`):** Resolved — prefer `jobUrl` (employer job posting page with Apply tab, consistent with Greenhouse `absolute_url`) with fallback to `applyUrl` when `jobUrl` is absent or invalid.
2. **Per-board response size ceiling (`maxFeedBodyBytes`):** Resolved — allow up to **8 MiB** (8,388,608 bytes) in `ashbyBudgetsSchema` to accommodate larger Ashby boards (150–250 jobs with both HTML and plain descriptions) without code changes; lower values remain configurable in Firestore `workerConfig/active`.
3. **Pluggable per-source strategy architecture:** Owner directed that new APIs be structured as an isolated strategy so adding future sources (e.g. Lever) is fast and localized; captured in [ashby-source-technical-plan.md](ashby-source-technical-plan.md).

## Documentation to update

- [architecture.md](architecture.md) — add Ashby source section and update production pipeline source list.
- [roadmap.md](roadmap.md) — record Ashby source delivery status upon completion.

## Proposed subtask breakdown

1. **Slice 1 — Core contracts & Firestore compatibility (`packages/core`, `packages/firestore`):** Add `'ashby'` source key, policy/retention, filters/budgets schemas, `workerJobConfigSchema.sources.ashby`, Firestore `SOURCES`/`MAX_RECORDS`, `phase: 'status'` guard, and backward-compatible `ingestionControl` defaults. _(Maps to AC-01, AC-02)_
2. **Slice 2 — Source Strategy registry & Ashby feed strategy (`apps/worker`):** Introduce a typed `SourceStrategy` registry in `apps/worker/src/ingestion/sources/registry.ts` (migrating `jobicy`, `himalayas`, `greenhouse` without behavior change), remove hardcoded source `if/else` branches from `run-feed.ts` and `production-pipeline.ts`, implement the `ashby` strategy (`ashby-wire.ts`, `ashby-filter.ts`, `ashby-vacancy.ts`, `ashby.ts`) with shared token-matching helper, and verify SSRF allowlisting, `prefilter` inheritance, and cross-source deduplication. _(Maps to AC-03, AC-04, AC-05, AC-06, AC-07)_
