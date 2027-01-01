# PRD: Curated Lever Job Board Source

- **Date:** 2027-01-01
- **Status:** Approved (owner, 2027-01-01 — Revision 1)
- **Affected modules:** `packages/core`, `packages/firestore`, `apps/worker`
- **Related epic or issue:** Source Expansion Phase 4 — follows [M0 Data Source Feasibility](m0-data-source-feasibility.md), [Greenhouse Phase 1 PRD](greenhouse-source-prd.md), [Greenhouse Phase 2 PRD](greenhouse-phase2-prefilter-prd.md), [Ashby Source PRD](ashby-source-prd.md), and [ADR-008](decisions/008.md)

## Goal

Expand JobScout's daily vacancy coverage for Germany, EU, and international remote engineering and applied-AI roles by ingesting postings from an owner-curated allowlist of public Lever Postings API boards across both global (`api.lever.co`) and EU (`api.eu.lever.co`) instances, delivering direct employer application links (`employer_ats`) with pre-ingestion filtering while staying strictly within GCP and Gemini Free Tier budgets.

## Context and project alignment

- Today, the production Cloud Run Job worker (`apps/worker/src/production-pipeline.ts`) ingests `jobicy`, `himalayas`, `greenhouse`, and `ashby` through the typed `SOURCE_STRATEGIES` registry (`apps/worker/src/ingestion/sources/registry.ts`) and centralized token-boundary-safe `candidate-filter.ts`.
- [M0 Data Source Feasibility](m0-data-source-feasibility.md) verified that the Lever public Postings API (`GET https://api.lever.co/v0/postings/{site}?mode=json`, and the EU regional instance `GET https://api.eu.lever.co/v0/postings/{site}?mode=json`) is an unauthenticated JSON endpoint returning a top-level array of published postings, including `id`, `text`, `categories`, `country`, `workplaceType`, `createdAt`, `descriptionPlain`, `description`, `lists`, `additionalPlain`, `hostedUrl`, and `applyUrl` (measured on `ajax`: 25 records, 292,626 bytes, all with substantial descriptions, locations, and direct URLs; empty board `lever` returned HTTP 200 with `[]`).
- Like Ashby, Lever returns full posting metadata and descriptions in a single JSON response per board (no second per-job detail round-trip required). Applying centralized pre-ingestion filtering (`candidate-filter.ts`) with `workerConfig.prefilter` inheritance (including `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`, and `seniorityExcludeKeywords`) **before** normalization and Firestore persistence protects Free Tier storage writes and Gemini ranking quota.
- Unlike Ashby and Greenhouse (which have a single API host), European employers using Lever are frequently hosted on the separate EU regional endpoint (`api.eu.lever.co`). Supporting both global and EU instances under one `lever` source is essential for Germany/EU coverage.
- Aligns with [architecture](architecture.md), [engineering standards](engineering-standards.md), and [ADR-008](decisions/008.md) (direct ranking with `reusedCount` caching and cross-source `employer_ats` deduplication preference).

## Dependencies

- Production Cloud Run Job worker entrypoint (`apps/worker/src/production-pipeline.ts`, `workerConfig/active`, `workerRuns/*`) — **Done** (Issue #70 / PR #71).
- Cross-source `employer_ats` deduplication preference (`apps/worker/src/screening/deduplication.ts`) — **Done** (Greenhouse Phase 1 Slice 3).
- Pluggable `SOURCE_STRATEGIES` registry (`apps/worker/src/ingestion/sources/registry.ts`) and centralized `candidate-filter.ts` — **Done** (Ashby Phase 3 and prefilter centralization).
- Owner-curated Lever site allowlist (global and/or EU) populated manually in Firestore `workerConfig/active` before live activation — **Pending live activation** (not a code blocker; all repository tests use synthetic `.example` fixtures).

## User scenarios

1. **Daily automated ingestion across global and EU Lever boards:** Cloud Scheduler triggers `job-scout-worker` (`1 vCPU / 512Mi`, `timeout = 2400s`). The worker reads `workerConfig/active`, ingests enabled permitted sources (`jobicy`, `himalayas`, `greenhouse`, `ashby`, `lever`), iterates sequentially over the owner's configured global (`api.lever.co`) and EU (`api.eu.lever.co`) Lever boards (up to 100 total), applies board-level and inherited `workerConfig.prefilter` rules before persistence, deduplicates against aggregator sources, and sends only new or changed vacancies to Gemini direct ranking.
2. **Direct employer link wins on cross-source duplicate:** A vacancy appears on both `himalayas` (aggregator link) and `lever` (direct employer ATS link). Deduplication keeps the direct `employer_ats` record (when description is present) and preserves `alsoSeenOn: ['himalayas']`.
3. **Structured Lever description sections preserved:** A Lever posting puts only a brief intro in `descriptionPlain`, lists core requirements and tech stack inside `lists[]`, and adds benefits in `additionalPlain`. Normalization preserves all three parts in readable order so Gemini ranking evaluates the full role requirements rather than only the intro paragraph.
4. **Multi-location and EU-hosted board support:** An EU-hosted employer board on `api.eu.lever.co` lists `categories.location: "Remote"`, `categories.allLocations: ["Berlin, Germany", "Remote - EU"]`, and `country: "DE"`. All location hints are preserved in `locationText` and evaluated against `locationIncludeKeywords` without fabricating contractual eligibility.
5. **Graceful handling of a migrated or broken company board:** One company in the curated list migrates away from Lever (or is configured on the wrong region) and returns HTTP `404` (or `5xx`, timeout, oversized response, or invalid JSON). The worker records a board-level skip and continues ingesting the remaining boards without aborting the run.
6. **Owner updates target companies without redeploying:** Owner adds or removes global or EU Lever site slugs in Firestore `workerConfig/active` under `sources.lever.settings.filters`; the next scheduled run picks up the change automatically with full Zod validation.

## In scope

- **Core contracts (`packages/core`):**
  - Extend `sourceKeySchema` with `'lever'`.
  - Add `'lever_curated'` retention policy and official Lever reference/attribution host validation (`github.com/lever/postings-api`, `www.lever.co`, `lever.co`, `jobs.lever.co`, `jobs.eu.lever.co`, `api.lever.co`, `api.eu.lever.co`, `hire.lever.co`) while keeping `scope: 'private_local'`, `export: 'blocked'`, and `ai: 'blocked'`.
  - Define `leverSiteSchema` (single safe path segment, rejecting `..` and separators), `leverFiltersSchema` (validated curated global and EU boards totaling `1..100` with no duplicates, plus optional `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`, and `seniorityExcludeKeywords`), `leverBudgetsSchema` (`maxPages <= 100`, `maxRecords <= 2_500`, `maxStatusAttempts: 0`, `maxFeedBodyBytes <= 8 MiB`, `maxFeedBytes <= 64 MiB`, `minRequestSpacingMs >= 1_000`, `maxRetries: 1`), and the `'lever'` variant in `sourceSettingsSchema`, `sourceIdentitySchema`, and `workerJobConfigSchema.sources`.
- **Firestore compatibility (`packages/firestore`):**
  - Register `'lever'` in ingestion `SOURCES` and `MAX_RECORDS` (`2_800`).
  - Reject `phase: 'status'` for `'lever'` (mirroring `'himalayas'`, `'greenhouse'`, and `'ashby'`).
  - Default missing `retainedCounts.lever` to `0` and `deletionGaps.lever` to `false` when reading pre-existing `ingestionControl/worker` documents so existing Firestore datasets require no manual migration.
- **Worker strategy & pipeline wiring (`apps/worker`):**
  - Implement an offline-tested `lever` feed strategy (`apps/worker/src/ingestion/sources/lever*.ts`) registered in `SOURCE_STRATEGIES` (`apps/worker/src/ingestion/sources/registry.ts`) and `SOURCE_ORDER`, reusing the sequential `FeedSourceAdapter` page cursor (1 page = 1 configured board) with per-board fault isolation.
  - Apply centralized `candidate-filter.ts` pre-ingestion filtering (`categories.department` / `categories.team`, `categories.location` / `categories.allLocations` / `country`, `text` as title, `categories.level` as seniority) with fail-open semantics on missing metadata, inheriting all `workerConfig.prefilter` keyword lists (including `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, and `titleExcludeKeywords`) as a deduplicated union.
  - Normalize Lever postings to `VacancyObservation`, combining `descriptionPlain` (fallback sanitized `description`), `lists` sections (`text` + sanitized `content`), and `additionalPlain` (fallback sanitized `additional`), mapping `createdAt` (epoch ms) to ISO `publishedAt`, preserving location/country/`workplaceType` wording without inferring remote/Germany contractual eligibility, and mapping `hostedUrl` (fallback `applyUrl`) to `application.destination = { kind: 'employer_ats', url }`.
  - Enforce strict SSRF allowlisting in `leverStrategy.isAllowedTarget`: only `https://api.lever.co/v0/postings/<configuredGlobalSite>?mode=json` and `https://api.eu.lever.co/v0/postings/<configuredEuSite>?mode=json` with redirects disabled.
  - Deterministic offline unit tests and synthetic fixtures (`.example` domains, zero real company lists or personal data).

## Out of scope

- Other ATS or aggregator sources (`personio`, `recruitee`, `smartrecruiters`, `arbeitnow`, `dou`, `remotive`).
- Lever `skip`/`limit` multi-page pagination within a single board (deferred — YAGNI unless a curated board exceeds the 8 MiB single-response ceiling; see Open Questions).
- Lever `salaryRange` / compensation parsing or structured salary filtering (deferred — YAGNI for preliminary triage).
- Automated company discovery, site-slug enumeration, automatic global-to-EU region fallback probing, or committing real company allowlists to Git.
- Automated vacancy closure inference from board omission (`maxStatusAttempts: 0`).
- Changing `sourcePolicySchema.ai` from `z.literal('blocked')`.
- Changes to `apps/web`, `packages/agent`, Firestore composite indexes, or `infra/terraform`.

## Key invariants and variation points

- **Invariants:**
  - **Private personal scope:** `scope: 'private_local'`, `export: 'blocked'`, no public display, no raw vacancy datasets or real board lists in Git.
  - **SSRF & transport safety:**
    - Only two fixed HTTPS origins are permitted: `https://api.lever.co` (for configured global boards) and `https://api.eu.lever.co` (for configured EU boards). Wildcard subdomains (`*.lever.co`) are forbidden.
    - Exact path `/v0/postings/<configuredSite>` and exact query `?mode=json` (no extra query parameters, no fragment, no userinfo).
    - A site configured only for the EU instance is rejected against `api.lever.co` and vice versa (no cross-region probing).
    - `site` validated to a single safe path segment (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, rejecting `..`, `/`, `\`, `?`, `#`), zero redirects followed, private/link-local IP blocking, per-response and per-run byte/time caps.
  - **Data fidelity & non-fabrication:**
    - `externalId` uniquely scopes each posting to its board (`${site}:${posting.id}`, or region-qualified if the same slug appears in both regions — resolved in Technical Plan) to prevent cross-company collisions.
    - `text` maps to `content.title`; `site` serves as `employerName` and `sourceEmployerKey`.
    - `workplaceType` and `country` are never converted into an assertion of Germany remote eligibility, `worldwide` work location, or employer headquarters country; `categories.location`, `categories.allLocations`, `country`, and non-`"unspecified"` `workplaceType` are preserved as source wording (`locationText` / `workLocation: { kind: 'wording', text }`), while `employerCountry`, `postingLanguage`, `requiredLanguages`, `timezones`, and `contractualEligibility` remain `{ kind: 'unknown' }`.
    - `hostedUrl` (fallback `applyUrl` if `hostedUrl` is absent/invalid) maps to `application.destination = { kind: 'employer_ats', url }` and `origin.listingUrl = url` (must be valid HTTPS); `applicationEmail` and `generalContactEmail` remain `null`.
    - `createdAt` (epoch milliseconds) is converted to UTC ISO-8601 `publishedAt`; missing/invalid values become `null` (with `invalid_publication_date` diagnostic when supplied but invalid).
    - `descriptionPlain`/`description`, `lists`, and `additionalPlain`/`additional` are treated as untrusted input, HTML-sanitized via the existing description normalizer, and bounded by existing description byte limits (64 KiB).
  - **Conservative pre-filter:** Reuses `candidate-filter.ts` (token-boundary-safe normalized matching, no user regex/ReDoS); fail-open when department/team, location, or seniority (`categories.level`) is missing/blank; never filters by language, salary, or inferred legal eligibility.
  - **Fault isolation:** One failing board (`404`, `5xx`, timeout, `body_limit`, `invalid_media_type`, `invalid_envelope`) or one malformed posting item never aborts remaining boards or valid postings in the same run; if all boards in a run are skipped, the source pass fails (`failIfAllBoardsSkipped: true`).
  - **Backward compatibility:** Existing `ingestionControl/worker` and `workerConfig/active` documents without `lever` continue to validate and operate seamlessly.
  - **Zero new dependencies & zero Firestore composite indexes.**
- **Variation points:**
  - Configured global and EU Lever boards, board-level keyword filters, and global `workerConfig.prefilter` vary via Firestore `workerConfig/active` without code changes.
  - HTTP transport, DNS lookup, clock, and sleep are injected via existing `FeedSourceAdapter` / `createHttpAttempt` seams for deterministic offline testing.

## Input examples and sources

- **HTTP payload (synthetic Lever v0 fixture, `GET https://api.eu.lever.co/v0/postings/acme-eu?mode=json`):**
  ```json
  [
    {
      "id": "a1b2c3d4-5e6f-4789-8abc-1234567890ef",
      "text": "Senior Backend Engineer (TypeScript)",
      "categories": {
        "commitment": "Full-time",
        "department": "Engineering",
        "team": "Platform",
        "location": "Berlin, Germany",
        "allLocations": ["Berlin, Germany", "Remote - EU"],
        "level": "Senior"
      },
      "country": "DE",
      "workplaceType": "remote",
      "createdAt": 1767000000000,
      "descriptionPlain": "Join our Berlin platform engineering team.",
      "description": "<p>Join our Berlin platform engineering team.</p>",
      "lists": [
        {
          "text": "Requirements",
          "content": "<li>5+ years with TypeScript and Node.js</li><li>Distributed systems experience</li>"
        }
      ],
      "additionalPlain": "We offer flexible remote work across EU timezones.",
      "additional": "<p>We offer flexible remote work across EU timezones.</p>",
      "hostedUrl": "https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef",
      "applyUrl": "https://jobs.eu.lever.co/acme-eu/a1b2c3d4-5e6f-4789-8abc-1234567890ef/apply"
    }
  ]
  ```
- **Firestore configuration (`workerConfig/active` → `sources.lever`):**
  - `enabled: true`
  - `policy`: official Lever references (`https://github.com/lever/postings-api`, `https://www.lever.co/legal/terms-of-service`), `verifiedOn`, non-expired `validUntil`, `scope: 'private_local'`, `retention: 'lever_curated'`, `collect/status/store/display/measure: 'allowed'`, `export: 'blocked'`, `ai: 'blocked'`.
  - `settings`: regional allowlist of configured global and/or EU site slugs, optional keyword filters, and bounded `budgets`.

## Priority order and trade-offs

`Security & SSRF isolation > Correctness & data fidelity > Free-Tier cost control > Fault tolerance across boards > Breadth of coverage`

- **Permitted trade-offs:**
  - Sequential board fetching with `>= 1s` spacing (simple, polite to Lever, < 3 minutes for 100 boards).
  - Pre-ingestion keyword filtering (board-level + inherited `workerConfig.prefilter`) via `candidate-filter.ts` to prevent non-engineering or non-target roles from consuming Firestore writes and Gemini RPD quota.
  - Using the configured Lever `site` slug as `employerName` (Lever's public postings API does not return a separate company display name).
  - Requiring explicit regional configuration (global vs EU) rather than automatically probing both hosts on `404` (preserves strict SSRF boundaries and halves wasted requests).
- **Forbidden trade-offs:**
  - Wildcard host allowlists (`*.lever.co`), redirect following, extra query parameter injection, or fetching URLs embedded in posting descriptions.
  - Dropping `lists[]` or `additionalPlain` content when building the normalized description.
  - Guessing Germany remote/contractual eligibility from `workplaceType: "remote"` or `country: "DE"`.
  - Storing real employer lists, real vacancy payloads, or personal/recruiter contacts in Git.

## Technical constraints

- Strict TypeScript, ESM, `erasableSyntaxOnly`, `.ts` relative imports, Zod validation at every external boundary, `pnpm lint:architecture` clean.
- Zero new npm dependencies; reuse built-in `URL`, `JSON.parse`, `candidate-filter.ts`, and existing HTML-to-text normalizer (`apps/worker/src/ingestion/description.ts`).
- Offline-only deterministic unit and emulator integration tests; zero live network calls in tests or CI.

## Complexity justification (KISS and YAGNI)

- **Single `SourceKey: 'lever'` supporting both global and EU boards:** Reuses `SOURCE_STRATEGIES` and the sequential `FeedSourceAdapter` page cursor (`page = boardIndex + 1`) instead of splitting `'lever_global'` and `'lever_eu'` into two separate sources with duplicated schemas, Firestore counters, and policies.
- **Explicit regional board assignment (no automatic `api.lever.co` → `api.eu.lever.co` fallback):** Concrete security and cost need — automatic cross-host fallback would double requests on migrated `404` boards and weaken the exact per-board SSRF allowlist.
- **Composing `descriptionPlain` + `lists` + `additionalPlain`:** Concrete data-fidelity need — Lever postings routinely place role requirements and responsibilities inside `lists[]` HTML blocks; ignoring `lists` would starve downstream AI screening of the most important evidence.
- **Centralized `candidate-filter.ts` + full `workerConfig.prefilter` inheritance (including `seniorityExcludeKeywords`):** Concrete cost and consistency need — reuses existing tested matching logic instead of adding a new filter engine, while keeping board-level prefiltering consistent with `prefilterCandidates`.
- **Deferred (YAGNI):** Per-board `skip`/`limit` pagination, `salaryRange` parsing, automated closure inference via board diffing, automated company discovery, and `policy.ai` schema migration.

## Functional requirements

- **FR-01 (Core schema & policy):** `packages/core` accepts `'lever'` in `sourceKeySchema`, `sourceIdentitySchema`, `sourcePolicySchema` (with `retention: 'lever_curated'` and official Lever hosts), `sourceSettingsSchema`, and `workerJobConfigSchema.sources` (allowing `lever` alone or alongside other sources to satisfy the at-least-one-enabled rule).
- **FR-02 (Firestore compatibility):** `packages/firestore` persists `'lever'` ingestion runs, source health, and vacancies, rejects `phase: 'status'` for `'lever'`, and defaults missing `retainedCounts.lever` (`0`) and `deletionGaps.lever` (`false`) on legacy `ingestionControl/worker` reads.
- **FR-03 (Global/EU board iteration & SSRF boundary):** Worker fetches `https://api.lever.co/v0/postings/<site>?mode=json` for configured global boards and `https://api.eu.lever.co/v0/postings/<site>?mode=json` for configured EU boards sequentially via page cursors. `leverStrategy.isAllowedTarget` permits only exact configured host + `/v0/postings/<site>` + `?mode=json` with zero redirects.
- **FR-04 (Centralized pre-ingestion filtering & `prefilter` inheritance):** Adapter evaluates postings via `candidate-filter.ts` against merged board-level filters and `workerConfig.prefilter` (`departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`, `seniorityExcludeKeywords`) using fail-open semantics for missing department, location, or seniority metadata.
- **FR-05 (Field mapping & normalization fidelity):** Adapter normalizes surviving postings into `VacancyObservation`:
  - `id` → `externalId` (board-scoped) & deterministic `recordId`.
  - `text` → `content.title`.
  - `descriptionPlain` (fallback `description`) + `lists[]` (`text` + `content`) + `additionalPlain` (fallback `additional`) → sanitized, bounded `content.description` (or `description_missing` when all absent/blank).
  - `categories.location`, `categories.allLocations`, `country`, and non-`"unspecified"` `workplaceType` → deduplicated `locationText` & `workLocation: { kind: 'wording', text }` (or `{ kind: 'unknown' }` when absent).
  - `categories.commitment` → `employmentTypes`; `categories.level` → `seniority`.
  - `createdAt` (epoch ms) → ISO-8601 `publishedAt` (or `null` + `invalid_publication_date` when supplied but invalid).
  - `hostedUrl` (fallback `applyUrl`) → `application.destination = { kind: 'employer_ats', url }` and `origin.listingUrl = url`.
  - `employerCountry`, `postingLanguage`, `requiredLanguages`, `timezones`, `contractualEligibility` → `{ kind: 'unknown' }`; `applicationEmail` / `generalContactEmail` → `null`.
- **FR-06 (Per-board & per-item fault isolation):** Board-level `404`, `5xx`, timeout, `body_limit`, `invalid_media_type`, or `invalid_envelope` (e.g. non-array JSON) skips only that board and advances to the next board cursor while fatal/control errors still abort; if all boards are skipped, the pass fails (`failIfAllBoardsSkipped: true`). Malformed individual postings produce per-item diagnostics without discarding valid sibling postings.
- **FR-07 (Deduplication compatibility):** Ingested Lever vacancies with descriptions participate in cross-source deduplication as `employer_ats`, winning over equivalent `'aggregator'` listings while preserving `alsoSeenOn`.

## Non-functional requirements

- **NFR-01 (Budget bounds):** `maxPages <= 100`, `maxRecords <= 2_500`, `maxFeedAttempts <= 200`, `maxStatusAttempts === 0`, `maxAttempts <= 200`, `maxFeedBodyBytes <= 8 MiB` (8,388,608 bytes), `maxStatusBodyBytes === 0`, `maxFeedBytes <= 64 MiB`, `maxStatusBytes === 0`, `maxBytes <= 64 MiB`, `attemptTimeoutMs <= 15_000 ms`, `feedElapsedMs <= 300_000 ms`, `maxElapsedMs <= 360_000 ms`, `minRequestSpacingMs >= 1_000 ms`, `maxRetainedRecords <= 2_800`, `confirmationIntervalMs <= 86_400_000 ms`, `maxRetries === 1`.
- **NFR-02 (Security):** Strict SSRF host/path/query allowlist (`api.lever.co` and `api.eu.lever.co` only, exact `?mode=json`), zero redirects, `site` rejects path traversal (`..`, `/`, `\`, `?`, `#`), untrusted HTML sanitized via existing description normalizer, zero secrets or real board lists in Git.
- **NFR-03 (Dependencies & indexes):** Zero new npm packages; zero new Firestore composite indexes.
- **NFR-04 (Determinism):** 100% of unit and integration tests run offline with injected clocks, DNS, and HTTP transport.

## Acceptance criteria

- **AC-01:** `sourceSettingsSchema`, `sourcePolicySchema`, `sourceIdentitySchema`, and `workerJobConfigSchema` accept valid `'lever'` configs (global-only, EU-only, and mixed global + EU) and reject empty board lists, duplicate board entries, > 100 total boards, invalid site slugs (e.g. `../etc`, spaces, empty), non-official policy references, wrong retention values, and out-of-range budgets.
- **AC-02:** `packages/firestore` accepts `'lever'` feed runs, rejects `'lever'` status attempts, and reads pre-existing `ingestionControl/worker` documents missing `lever` fields without error (defaulting `retainedCounts.lever = 0`, `deletionGaps.lever = false`).
- **AC-03:** `readLeverPage` iterates configured global and EU boards sequentially via page cursors targeting `https://api.lever.co/v0/postings/<site>?mode=json` and `https://api.eu.lever.co/v0/postings/<site>?mode=json`, applies centralized `candidate-filter.ts` rules (department/team, location/allLocations/country, title, seniority) with fail-open semantics, and normalizes surviving postings with board-scoped `externalId` and `employer_ats` destination.
- **AC-04:** Lever normalization combines `descriptionPlain` (or sanitized `description`), `lists[]` headings and sanitized HTML items, and `additionalPlain` (or sanitized `additional`) into a clean bounded description (marking `description_missing` when all are absent/blank), converts epoch-ms `createdAt` to UTC ISO `publishedAt`, preserves `hostedUrl` with `applyUrl` fallback, and keeps unknown language/country/eligibility fields `{ kind: 'unknown' }`.
- **AC-05:** Per-board failures (`404`, `5xx`, timeout, `body_limit`, `invalid_media_type`, non-array JSON / `invalid_envelope`) return `ok: true` with `skippedBoardError` and advance to the next board (failing the source pass if all boards are skipped); malformed individual postings produce per-item diagnostics without discarding valid sibling postings.
- **AC-06:** `leverStrategy.isAllowedTarget` (via `SOURCE_STRATEGIES` and `production-pipeline.ts`) permits only configured `https://api.lever.co/v0/postings/<globalSite>?mode=json` and `https://api.eu.lever.co/v0/postings/<euSite>?mode=json`, rejecting unconfigured sites, cross-region mismatches, missing/extra query parameters, extra path segments, or other hosts; `applyPrefilterForEffectiveSource` merges all `workerConfig.prefilter` keyword lists (including `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`) into Lever filters.
- **AC-07:** Cross-source deduplication prefers a Lever `employer_ats` record with a description over a duplicate aggregator record and records `alsoSeenOn`.

## Test requirement sketch

- **Core unit tests (`packages/core`):** Schema validation for `leverSiteSchema`, `leverFiltersSchema`, `leverBudgetsSchema`, `sourcePolicySchema`, `sourceSettingsSchema`, `sourceIdentitySchema`, and `workerJobConfigSchema`.
- **Firestore unit/integration tests (`packages/firestore`):** Legacy `ingestionControl/worker` backward-compatibility read, `phase: 'status'` rejection for `'lever'`, and persistence of `'lever'` observations.
- **Worker unit tests (`apps/worker`):**
  - `lever-feed.test.ts`: multi-board global + EU pagination, empty board `[]`, centralized filter evaluation (department/team, location/allLocations/country, title, `categories.level` seniority + fail-open), composite description (`descriptionPlain` + `lists` + `additionalPlain` + HTML fallbacks), `createdAt` epoch-ms conversion & invalid timestamp diagnostics, `hostedUrl` → `applyUrl` fallback, malformed item isolation, and per-board fault isolation.
  - `production-pipeline.test.ts`: `lever` registration in `SOURCE_STRATEGIES` / `SOURCE_ORDER`, full `workerConfig.prefilter` inheritance (including `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`), and SSRF allow/deny matrix (global vs EU, cross-region rejection, query manipulation).
  - `deduplication.test.ts`: `lever` (`employer_ats`) preference over aggregator with `alsoSeenOn`.
- **Manual owner verification (separate, non-gated):** Live test against owner-curated Lever boards in Firestore `workerConfig/active` after merge.

## Edge cases and failure scenarios

- **Board returns `[]` (HTTP 200, 2 bytes):** Valid empty board (as observed in M0 on `lever`); returns `0` items and advances cleanly to the next board without error.
- **Board returns JSON object instead of array (e.g. `{ "error": ... }`):** Treated as `invalid_envelope` and isolated to that board.
- **Description split across `descriptionPlain`, `lists`, and `additionalPlain`:** Any subset may be present; when `descriptionPlain` is missing/blank but `lists` or `additionalPlain` is present, the posting still produces a valid description rather than `description_missing`.
- **Oversize composite description (> 64 KiB):** Rejected per-item with `oversize_item` without affecting sibling postings on the same board.
- **`workplaceType: "unspecified"`:** Ignored when building `locationText` so noisy placeholder text is not appended.
- **Invalid `createdAt` (e.g. string, `NaN`, negative, or far out-of-range integer):** Sets `publishedAt: null` and appends `invalid_publication_date` diagnostic without dropping the posting.
- **Large board response (> `maxFeedBodyBytes`):** Fails with `body_limit` and skips only that board via per-board fault isolation.
- **Fatal/control error (e.g. `cancelled`, `deadline_exceeded`, `access_denied`, `rate_limit`):** Not in `ISOLATED_ERRORS`; aborts the feed pass immediately.

## Open questions

All open questions were resolved by owner approval on 2027-01-01:

1. **Global vs EU board configuration shape in `workerConfig/active` (`sources.lever.settings.filters`):** Resolved — use separate optional `boards` (global `api.lever.co` site slugs) and `euBoards` (EU `api.eu.lever.co` site slugs) arrays, validated so `boards.length + euBoards.length` is between `1` and `100` with no duplicates within a region.
2. **Single full-board fetch vs `skip`/`limit` pagination:** Resolved — single `GET /v0/postings/<site>?mode=json` per board (matching Ashby, bounded by `maxFeedBodyBytes <= 8 MiB`).
3. **Primary application URL (`hostedUrl` vs `applyUrl`):** Resolved — prefer `hostedUrl` (employer job posting page) with fallback to `applyUrl` when `hostedUrl` is absent or invalid.

## Documentation to update

- [architecture.md](architecture.md) — add Lever source section (including global/EU endpoints) and update production pipeline source list.
- [roadmap.md](roadmap.md) — record Lever source delivery status upon completion.

## Proposed subtask breakdown

1. **Slice 1 — Core contracts & Firestore compatibility (`packages/core`, `packages/firestore`):** Add `'lever'` to `sourceKeySchema`, `sourceIdentitySchema`, `sourcePolicySchema` (`lever_curated`), `leverSiteSchema`, `leverFiltersSchema`, `leverBudgetsSchema`, `sourceSettingsSchema`, `workerJobConfigSchema.sources.lever`, Firestore `SOURCES`/`MAX_RECORDS`, `phase: 'status'` guard, and backward-compatible `ingestionControl` defaults. _(Maps to AC-01, AC-02)_
2. **Slice 2 — Lever Strategy, Prefilter Inheritance & Pipeline Integration (`apps/worker`):** Add `'lever'` to `ingestion/config.ts`, implement `lever-wire.ts`, `lever-filter.ts` (via `candidate-filter.ts`), `lever-vacancy.ts`, and `lever.ts`, register `leverStrategy` in `SOURCE_STRATEGIES` / `SOURCE_ORDER` with global + EU SSRF allowlisting and full `workerConfig.prefilter` inheritance (including `seniorityExcludeKeywords`), and verify cross-source deduplication. _(Maps to AC-03, AC-04, AC-05, AC-06, AC-07)_
