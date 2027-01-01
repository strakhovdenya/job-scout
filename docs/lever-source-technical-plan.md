# Technical plan: Curated Lever Job Board Source

- **Approved PRD:** [lever-source-prd.md](lever-source-prd.md) (Revision 1, approved 2027-01-01)
- **Status:** Approved (owner, 2027-01-01 — Revision 1)
- **Date:** 2027-01-01

## Existing architecture and affected modules

JobScout keeps strict monorepo boundaries (`apps/*` → `@job-scout/core`, `@job-scout/firestore`, `@job-scout/agent`; `packages/firestore` → `@job-scout/core`; checked via `pnpm lint:architecture`).

Because Source Expansion Phase 3 introduced the compile-time exhaustive `SOURCE_STRATEGIES` registry (`apps/worker/src/ingestion/sources/registry.ts`) and centralized `candidate-filter.ts`, onboarding `'lever'` requires **zero** branching edits to `apps/worker/src/ingestion/run-feed.ts` or `apps/worker/src/production-pipeline.ts`:

```mermaid
flowchart LR
  Pipeline[production-pipeline.ts] --> Registry[sources/registry.ts]
  FeedRunner[ingestion/run-feed.ts] --> Registry
  Registry --> Lever[leverStrategy]
  Lever --> LeverAdapter[sources/lever/lever.ts]
  LeverAdapter --> Wire[sources/lever/lever-wire.ts]
  LeverAdapter --> Vacancy[sources/lever/lever-vacancy.ts]
  Wire --> LeverFilter[sources/lever/lever-filter.ts]
  LeverFilter --> CandidateFilter[sources/candidate-filter.ts]
  Vacancy --> Description[ingestion/description.ts]
```

### Source strategy directory layout

With five strategies (`jobicy`, `himalayas`, `greenhouse`, `ashby`, `lever`), keeping all strategy files flat in `apps/worker/src/ingestion/sources/` would grow to 28+ files. Phase 2 organizes each strategy into its own subfolder while keeping shared cross-source modules at the root of `sources/`:

- Shared (`apps/worker/src/ingestion/sources/`): `registry.ts`, `candidate-filter.ts`, `keyword-match.ts`.
- Per-strategy folders: `sources/jobicy/`, `sources/himalayas/`, `sources/greenhouse/`, `sources/ashby/`, `sources/lever/` (each containing its adapter, wire decoder, filter, vacancy normalizer, and unit tests).
- Existing strategies (`jobicy`, `himalayas`, `greenhouse`, `ashby`) are moved mechanically with path-only import updates (`registry.ts`, `fixture-cli.ts`, `preview.ts`, `run-status.ts`, `preview-deadline.test.ts`) and zero behavior changes.

### Affected modules

| Package / App        | Files to add or update                                                                                                                                                                                                                                                    | Role                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`      | `src/ingestion/attempt.ts`, `src/ingestion/observation.ts`, `src/ingestion/source-settings.ts`, `src/worker-config.ts`, `src/index.ts`, plus unit tests                                                                                                                   | Add `'lever'` to `sourceKeySchema`, `sourceIdentitySchema`, `sourcePolicySchema`, `sourceSettingsSchema`, `workerJobConfigSchema`, export schemas   |
| `packages/firestore` | `src/ingestion/documents.ts`, `src/ingestion/attempt-repository.ts`, plus unit/integration tests                                                                                                                                                                          | Register `'lever'` in `SOURCES`/`MAX_RECORDS`, reject `phase: 'status'`, default missing `retainedCounts.lever` (`0`) & `deletionGaps.lever` (`false`) |
| `apps/worker`        | `src/ingestion/config.ts`, `src/ingestion/sources/lever/{lever,lever-wire,lever-filter,lever-vacancy,lever-feed.test}.ts`, `src/ingestion/sources/registry.ts`, plus mechanical folder move for `sources/{jobicy,himalayas,greenhouse,ashby}/` and import path updates     | Lever strategy implementation, global/EU SSRF allowlisting, full `workerConfig.prefilter` inheritance (`seniorityExcludeKeywords`), folder layout   |
| `docs`               | `docs/architecture.md`, `docs/roadmap.md`                                                                                                                                                                                                                                 | Document Lever source (global/EU endpoints) and update roadmap status upon completion                                                               |

## Contracts, data and state

### 1. Core Zod contracts (`packages/core`)

- `sourceKeySchema` (`packages/core/src/ingestion/attempt.ts`):
  - Extend to `z.enum(['jobicy', 'himalayas', 'greenhouse', 'ashby', 'lever'])`.
- `sourcePolicySchema` (`packages/core/src/ingestion/source-settings.ts`):
  - Add `'lever_curated'` to `retention` enum and map `EXPECTED_RETENTION.lever = 'lever_curated'`.
  - Extend `isOfficialReference('lever', reference)` to allow:
    - Exact hostnames: `www.lever.co`, `lever.co`, `jobs.lever.co`, `jobs.eu.lever.co`, `api.lever.co`, `api.eu.lever.co`, `hire.lever.co`.
    - Official docs repo: `url.hostname === 'github.com' && /^\/lever\/postings-api(?:\/|$)/i.test(url.pathname)`.
  - Preserve `scope: 'private_local'`, `export: 'blocked'`, `ai: 'blocked'`.
- `leverSiteSchema`:
  ```ts
  export const leverSiteSchema = z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
    .refine((value) => !value.includes('..'), {
      error: 'Lever site slug must not contain path traversal segments',
    });
  ```
- `leverFiltersSchema`:
  - `boards`: optional array of unique `leverSiteSchema` (`.max(100)`), representing global (`api.lever.co`) boards.
  - `euBoards`: optional array of unique `leverSiteSchema` (`.max(100)`), representing EU (`api.eu.lever.co`) boards.
  - Cross-field `.refine`: `(boards?.length ?? 0) + (euBoards?.length ?? 0)` must be `>= 1` and `<= 100`.
  - Optional keyword lists (all `nonblankText(64)`):
    - `departmentIncludeKeywords` (max 32)
    - `departmentExcludeKeywords` (max 32)
    - `locationIncludeKeywords` (max 64)
    - `titleIncludeKeywords` (max 128)
    - `titleExcludeKeywords` (max 300)
    - `seniorityExcludeKeywords` (max 64)
- `leverBudgetsSchema`:
  - `maxPages: positiveInt.max(100)`
  - `maxRecords: positiveInt.max(2_500)`
  - `maxFeedAttempts: positiveInt.max(200)`
  - `maxStatusAttempts: z.literal(0)`
  - `maxAttempts: positiveInt.max(200)`
  - `maxFeedBodyBytes: positiveInt.max(8 * MEBIBYTE)`
  - `maxStatusBodyBytes: z.literal(0)`
  - `maxFeedBytes: positiveInt.max(64 * MEBIBYTE)`
  - `maxStatusBytes: z.literal(0)`
  - `maxBytes: positiveInt.max(64 * MEBIBYTE)`
  - `maxElapsedMs: positiveInt.max(360_000)`
  - `feedElapsedMs: positiveInt.max(300_000)`
  - `attemptTimeoutMs: positiveInt.max(15_000)`
  - `minRequestSpacingMs: positiveInt.min(1_000)`
  - `maxRetainedRecords: positiveInt.max(2_800)`
  - `confirmationIntervalMs: positiveInt.max(86_400_000)`
  - `maxRetries: z.literal(1)`
  - Cross-field `.refine(...)`: `feedElapsedMs <= maxElapsedMs`, `maxFeedAttempts <= maxAttempts`, `maxFeedBodyBytes <= maxFeedBytes`, `maxFeedBytes <= maxBytes`.
- `sourceSettingsSchema`: add discriminated union member:
  - `source: z.literal('lever')`
  - `enabled: z.boolean()`
  - `policy: sourcePolicySchema.nullable()`
  - `hostname: z.literal('api.lever.co')`
  - `feedEndpoint: z.literal('https://api.lever.co/v0/postings')`
  - `euHostname: z.literal('api.eu.lever.co').optional()`
  - `euFeedEndpoint: z.literal('https://api.eu.lever.co/v0/postings').optional()`
  - `filters: leverFiltersSchema`
  - `budgets: leverBudgetsSchema`
  - `.refine(({ source, policy }) => policy === null || policy.source === source, ...)`
- `sourceIdentitySchema` (`packages/core/src/ingestion/observation.ts`):
  - For `source === 'lever'`: validate `${site}:${jobId}` where `site` passes `leverSiteSchema` and `jobId` is non-empty non-whitespace (`/^\S+$/u`).
- `workerJobConfigSchema.sources` (`packages/core/src/worker-config.ts`):
  - Add `lever: createWorkerSourceEntrySchema('lever').optional()` and include `sources.lever?.enabled === true` in the at-least-one-enabled refinement.

### 2. Firestore compatibility (`packages/firestore`)

- `packages/firestore/src/ingestion/documents.ts`:
  - Update `SOURCES = ['jobicy', 'himalayas', 'greenhouse', 'ashby', 'lever'] as const` and `MAX_RECORDS.lever = 2_800`.
  - In `readControl`, default missing `retainedCounts.lever` to `0` and `deletionGaps.lever` to `false` (preserving compatibility with existing `ingestionControl/worker` documents).
- `packages/firestore/src/ingestion/attempt-repository.ts`:
  - Add `source === 'lever'` to `isStatusUnsupported(source, phase)` so `phase: 'status'` is rejected with `invalid_input`.
- Zero new Firestore collections or composite indexes.

### 3. Lever wire decoding, filtering, normalization, and registry (`apps/worker`)

- **Ordered board targets (`lever.ts`):**
  - Build a deterministic ordered list of `{ region: 'global' | 'eu', site: string }`: global `filters.boards` first, then `filters.euBoards`.
  - `leverFeedRequest(settings, pageNumber)` resolves `entry = targets[pageNumber - 1]`:
    - `global` → `${settings.feedEndpoint}/${entry.site}?mode=json` (`https://api.lever.co/v0/postings/<site>?mode=json`)
    - `eu` → `${settings.euFeedEndpoint ?? 'https://api.eu.lever.co/v0/postings'}/${entry.site}?mode=json` (`https://api.eu.lever.co/v0/postings/<site>?mode=json`)
  - `readLeverPage` uses `FeedSourceAdapter<'lever'>` with `1 page = 1 board`, `ISOLATED_ERRORS` per-board isolation, `inspectPage`, and per-item normalization.
- **Wire decoding (`lever-wire.ts`):**
  - Parses UTF-8 JSON and validates a top-level array (`z.custom<unknown[]>(Array.isArray)`); rejects non-array JSON (objects, primitives, `null`) with `invalid_envelope`.
  - Empty array `[]` returns `ok: true`, `jobs: []`, and advances `next` cursor to the next board.
  - Filters postings via `matchesLeverFilter(posting, compiledFilters)` before slicing to `remainingItems`.
- **Pre-ingestion filter (`lever-filter.ts` → `candidate-filter.ts`):**
  - Extracts from raw posting record:
    - `title`: `typeof record.text === 'string' ? record.text : undefined`
    - `departments`: non-blank strings from `[categories.department, categories.team]`
    - `locations`: non-blank strings from `[categories.location, ...categories.allLocations, record.country]`
    - `seniorities`: non-blank string from `[categories.level]`
  - Delegates directly to `compileCandidateFilter` / `matchesCandidateFilter` from `candidate-filter.ts` (token-boundary-safe normalized matching, fail-open when department, location, or seniority is absent/blank).
- **Normalization (`lever-vacancy.ts`):**
  - `id`: trimmed non-blank string (`1..128` chars) → `externalId = "${site}:${id}"`, `recordId = deriveRecordId('lever', externalId)`.
  - `text`: required non-blank title (`invalid_required_text` if invalid).
  - `application.destination`: validate `hostedUrl` with HTTPS URL schema first; if absent/invalid, fall back to `applyUrl`. Reject item with `unsafe_listing_url` if neither is valid HTTPS. Maps to `{ kind: 'employer_ats', url }` and `origin.listingUrl = url`.
  - `employerName`: `site`; `sourceEmployerKey`: `site`.
  - Composite description:
    1. Intro: `descriptionPlain` (if non-blank string) else `description` (HTML string, converted to clean text via `normalizeDescription`).
    2. Structured `lists[]`: for each valid object with non-blank `text` and/or `content` (HTML string), normalize heading and HTML content into readable section text.
    3. Closing: `additionalPlain` (if non-blank string) else `additional` (HTML string).
    - Combine non-empty sections in order (`intro`, `lists`, `closing`) and pass through `normalizeDescription` so terminal/bidi controls are stripped and the 64 KiB description byte cap is enforced (`oversize_item` if exceeded; `description_missing` if all sections are absent/blank).
  - `locationText` & `workLocation`: combine unique non-blank strings from `categories.location`, `categories.allLocations[]`, `country`, and `workplaceType` (skipping `"unspecified"` case-insensitively, and skipping `workplaceType` if already contained in an existing location part). Join with `'; '` → `{ kind: 'wording', text }`, or `{ kind: 'unknown' }` if empty.
  - `employmentTypes`: non-blank `categories.commitment` → `[trimmed]`, else `null`.
  - `seniority`: non-blank `categories.level` → `[trimmed]`, else `null`.
  - `createdAt`: finite positive safe integer (epoch ms) convertible to a valid ISO-8601 instant → `publishedAt`; if supplied but invalid, `publishedAt: null` and push `invalid_publication_date`.
  - `employerCountry`, `postingLanguage`, `requiredLanguages`, `timezones`, `contractualEligibility`: `{ kind: 'unknown' }`.
  - `applicationEmail` / `generalContactEmail`: `null`.
  - Record `invalid_optional_field` when optional fields (`categories`, `lists`, `country`, `workplaceType`, `descriptionPlain`/`description`/`additionalPlain`/`additional`) are supplied with unexpected types.
- **Registry & Prefilter Inheritance (`apps/worker/src/ingestion/sources/registry.ts`):**
  - Extend `mergeBoardPrefilter` to also merge `seniorityExcludeKeywords` alongside `departmentIncludeKeywords`, `departmentExcludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`, and `locationIncludeKeywords`.
  - Register `leverStrategy` in `SOURCE_STRATEGIES` and `'lever'` in `SOURCE_ORDER`:
    - `commitMode: 'deferred_batches'`, `failIfAllBoardsSkipped: true`, `expectedItems: () => 0`.
    - `isAllowedTarget`: checks `source === 'lever'`, `phase === 'feed'`, `url.search === '?mode=json'`, and exact match against either global (`url.origin === 'https://api.lever.co'` + `url.pathname === '/v0/postings/' + site` for `site ∈ filters.boards`) or EU (`url.origin === 'https://api.eu.lever.co'` + `url.pathname === '/v0/postings/' + site` for `site ∈ filters.euBoards`).
    - `applyPrefilter`: `mergeBoardPrefilter(settings.filters, prefilter)`.
    - `readPage`: `readLeverPage(context.input, context.get, context.inspectPage)`.

## Reliability, security and resource use

- **SSRF boundary (`leverStrategy.isAllowedTarget`):**
  - Only `https://api.lever.co/v0/postings/<configuredGlobalSite>?mode=json` and `https://api.eu.lever.co/v0/postings/<configuredEuSite>?mode=json` are permitted.
  - Rejects unconfigured sites, cross-region mismatches (EU site against `api.lever.co` or global site against `api.eu.lever.co`), missing/altered/extra query parameters, extra path segments, non-HTTPS schemes, and any other hosts.
  - Redirects remain disabled in `createHttpAttempt`; private/link-local IP blocking remains enforced.
- **Fault isolation:**
  - `ISOLATED_ERRORS` (`http_error`, `provider_unavailable`, `invalid_envelope`, `invalid_media_type`, `body_limit`, `timeout`, `transport`) skip only the failing board (`ok: true`, `returnedCount: 0`, `skippedBoardError`, advance cursor).
  - Fatal/control errors (`cancelled`, `deadline_exceeded`, `access_denied`, `rate_limit`) abort the feed pass immediately.
  - If all boards in a run are skipped, `run-feed.ts` fails the pass via `strategy.failIfAllBoardsSkipped === true`.
  - Individual malformed postings record per-item diagnostics without dropping valid sibling postings.
- **Resource & Free Tier bounds:**
  - Sequential board fetch (`minRequestSpacingMs >= 1_000`), `maxPages <= 100`, `maxRecords <= 2_500`, `maxFeedBodyBytes <= 8 MiB`, `maxFeedBytes <= 64 MiB`, `feedElapsedMs <= 300_000`, `maxElapsedMs <= 360_000`.
  - `commitMode: 'deferred_batches'` commits observations in 20-item batches outside the zero-item opportunity hold.
  - Centralized pre-ingestion filtering + `workerConfig.prefilter` inheritance keeps Firestore writes and Gemini RPD bounded.
- **Explicit prohibitions:**
  - No new npm dependencies, no new Firestore composite indexes, no wildcard SSRF hosts, no cross-region fallback probing, no real company board lists or real vacancy payloads in Git, no `policy.ai` schema mutation, no changes to `apps/web`, `packages/agent`, or `infra/terraform`.

## Implementation phases

### Phase 1: Core contracts & Firestore compatibility (Slice 1)

- **Goal and affects:** Add `'lever'` schema contracts to `packages/core` and backward-compatible persistence support to `packages/firestore`.
  - `packages/core/src/ingestion/attempt.ts`
  - `packages/core/src/ingestion/observation.ts`
  - `packages/core/src/ingestion/source-settings.ts`
  - `packages/core/src/worker-config.ts`
  - `packages/core/src/index.ts`
  - `packages/firestore/src/ingestion/documents.ts`
  - `packages/firestore/src/ingestion/attempt-repository.ts`
- **Dependencies:** Approved PRD Revision 1 (Done).
- **Tasks:**
  1. Add `'lever'` to `sourceKeySchema`, `sourceIdentitySchema` (`${site}:${jobId}`), `EXPECTED_RETENTION` (`lever_curated`), `isOfficialReference`, `sourcePolicySchema.retention`, `leverSiteSchema`, `leverFiltersSchema` (`boards` + `euBoards` totaling `1..100` + optional keyword lists including `seniorityExcludeKeywords`), `leverBudgetsSchema`, and `sourceSettingsSchema`.
  2. Add `lever` to `workerSourcesSchema` in `worker-config.ts` and export new Lever schemas from `packages/core/src/index.ts`.
  3. Update `packages/firestore` `SOURCES`, `MAX_RECORDS.lever = 2_800`, `isStatusUnsupported` for `'lever'`, and backward-compatible `readControl` defaults (`retainedCounts.lever = 0`, `deletionGaps.lever = false`).
- **Tests and documentation:**
  - Unit tests in `packages/core/src/ingestion/source-settings.test.ts`, `packages/core/src/ingestion/observation.test.ts`, and `packages/core/src/worker-config.test.ts`.
  - Unit/integration tests in `packages/firestore/src/ingestion/` verifying legacy `ingestionControl/worker` reads, `'lever'` status-phase rejection, and `'lever'` observation persistence.
- **Done when:** AC-01 and AC-02 pass with `pnpm check`, `pnpm build`, and `pnpm lint:architecture` green.

### Phase 2: Lever Source Strategy, Prefilter Inheritance & Pipeline Integration (Slice 2)

- **Goal and affects:** Organize source strategies into per-source subfolders (`sources/{jobicy,himalayas,greenhouse,ashby,lever}/`), implement the `lever` feed strategy under `sources/lever/`, register it in `SOURCE_STRATEGIES` / `SOURCE_ORDER`, extend `mergeBoardPrefilter` with `seniorityExcludeKeywords`, and verify end-to-end SSRF, prefiltering, and deduplication behavior.
  - `apps/worker/src/ingestion/config.ts`
  - `apps/worker/src/ingestion/sources/lever/lever-filter.ts`
  - `apps/worker/src/ingestion/sources/lever/lever-wire.ts`
  - `apps/worker/src/ingestion/sources/lever/lever-vacancy.ts`
  - `apps/worker/src/ingestion/sources/lever/lever.ts`
  - `apps/worker/src/ingestion/sources/registry.ts`
  - Mechanical move (path-only import updates, zero behavior change): `apps/worker/src/ingestion/sources/{jobicy,himalayas,greenhouse,ashby}/` + `fixture-cli.ts`, `preview.ts`, `run-status.ts`, `preview-deadline.test.ts`
  - `docs/architecture.md`, `docs/roadmap.md`
- **Dependencies:** Phase 1 merged or on same feature branch.
- **Tasks:**
  1. Mechanically group existing `jobicy*`, `himalayas*`, `greenhouse*`, and `ashby*` files into `sources/<source>/` subfolders and update relative import paths (zero behavior change).
  2. Extend `EffectiveSourceSettings` and `resolveSourceSettings` in `apps/worker/src/ingestion/config.ts` for `'lever'`.
  3. Implement `sources/lever/lever-filter.ts` (delegating to `../candidate-filter.ts`), `sources/lever/lever-wire.ts` (top-level JSON array decoding + filtering + cursoring), `sources/lever/lever-vacancy.ts` (composite description from `descriptionPlain`/`description` + `lists` + `additionalPlain`/`additional`, epoch-ms `createdAt`, location/country/`workplaceType` wording, `hostedUrl` → `applyUrl` fallback), and `sources/lever/lever.ts` (ordered global + EU board iteration + per-board fault isolation).
  4. Extend `mergeBoardPrefilter` in `apps/worker/src/ingestion/sources/registry.ts` to merge `seniorityExcludeKeywords`, and register `leverStrategy` in `SOURCE_STRATEGIES` and `'lever'` in `SOURCE_ORDER` with exact global/EU SSRF allowlisting.
  5. Update `docs/architecture.md` and `docs/roadmap.md`.
- **Tests and documentation:**
  - New `apps/worker/src/ingestion/sources/lever/lever-feed.test.ts` covering AC-03, AC-04, AC-05.
  - Updated `apps/worker/src/production-pipeline.test.ts` covering AC-06 (global/EU SSRF allow/deny matrix, cross-region rejection, query manipulation, and full `workerConfig.prefilter` inheritance including `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`).
  - Updated `apps/worker/src/screening/deduplication.test.ts` covering AC-07 (`lever` `employer_ats` preference over aggregator with `alsoSeenOn`).
  - All moved existing source tests remain 100% green proving zero regression from the path-only subfolder move.
- **Done when:** AC-03 through AC-07 pass, all existing source tests remain green, `pnpm check`, `pnpm build`, and `pnpm lint:architecture` pass, and docs are synchronized.

## Traceability and unresolved decisions

### PRD-to-Phase traceability

| PRD Criterion | Phase   | Primary Files                                                                          | Evidence                      |
| ------------- | ------- | -------------------------------------------------------------------------------------- | ----------------------------- |
| AC-01         | Phase 1 | `packages/core/src/ingestion/source-settings.ts`, `observation.ts`, `worker-config.ts` | Core Zod unit tests           |
| AC-02         | Phase 1 | `packages/firestore/src/ingestion/documents.ts`, `attempt-repository.ts`               | Firestore unit/emulator tests |
| AC-03         | Phase 2 | `apps/worker/src/ingestion/sources/lever/{lever,lever-wire,lever-filter}.ts`           | `lever-feed.test.ts`          |
| AC-04         | Phase 2 | `apps/worker/src/ingestion/sources/lever/lever-vacancy.ts`                             | `lever-feed.test.ts`          |
| AC-05         | Phase 2 | `apps/worker/src/ingestion/sources/lever/{lever,lever-wire}.ts`, `run-feed.ts`         | `lever-feed.test.ts`          |
| AC-06         | Phase 2 | `apps/worker/src/ingestion/sources/registry.ts`, `production-pipeline.ts`              | `production-pipeline.test.ts` |
| AC-07         | Phase 2 | `apps/worker/src/screening/deduplication.ts`                                           | `deduplication.test.ts`       |

### Complexity justification (KISS and YAGNI)

- **Retained: optional `euHostname` / `euFeedEndpoint` literals in `sourceSettingsSchema` with worker default.**
  - _Simpler alternative considered:_ Requiring both `euHostname` and `euFeedEndpoint` in every `workerConfig/active` document, or hardcoding both URLs outside `sourceSettingsSchema`.
  - _Why retained:_ Keeping `hostname`/`feedEndpoint` consistent with existing sources while making `euHostname`/`euFeedEndpoint` optional literals preserves strict Zod validation when supplied and avoids extra Firestore config boilerplate for global-only configs.
- **Retained: composite description builder in `lever-vacancy.ts` (`descriptionPlain`/`description` + `lists` + `additionalPlain`/`additional`).**
  - _Simpler alternative considered:_ Reading only `descriptionPlain`.
  - _Why retained:_ Lever postings routinely put requirements and responsibilities in `lists[]`; omitting `lists` would materially degrade screening accuracy.
- **Rejected:** Multi-page `skip`/`limit` cursor state, automatic `api.lever.co` → `api.eu.lever.co` retry fallback, separate `lever_global`/`lever_eu` `SourceKey` values, and `salaryRange` parsing.

### Unresolved decisions

None — all open questions from PRD Revision 1 were resolved by the owner on 2027-01-01. No new ADR is required because Lever follows the established `SOURCE_STRATEGIES` and package-boundary architecture.
