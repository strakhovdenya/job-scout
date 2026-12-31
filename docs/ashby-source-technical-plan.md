# Technical plan: Curated Ashby Job Board Source & Pluggable Source Strategy Registry

- **Approved PRD:** [ashby-source-prd.md](ashby-source-prd.md) (Revision 1, approved 2026-12-31)
- **Status:** Approved (owner, 2026-12-31 — Revision 1)
- **Date:** 2026-12-31

## Existing architecture and affected modules

JobScout keeps strict monorepo boundaries (`apps/*` → `@job-scout/core`, `@job-scout/firestore`, `@job-scout/agent`; `packages/firestore` → `@job-scout/core`; checked via `pnpm lint:architecture`).

Today, adding a new source requires editing hardcoded `if/else` chains in two worker orchestration files:

- `apps/worker/src/ingestion/run-feed.ts`: branches on `effective.source` in 4 places (`expectedItems`, `commit` batching mode, `read*Page` dispatch + detail-fetch wiring, and all-boards-skipped conclusion).
- `apps/worker/src/production-pipeline.ts`: branches on `settings.source` in `isAllowedTarget` and hardcodes `mergeGreenhousePrefilter` exclusively for `'greenhouse'`.

### Target architecture: typed `SourceStrategy` Registry (GoF Strategy)

To make `ashby` (and future APIs such as `lever`) pluggable in one isolated module without touching orchestration logic, `apps/worker/src/ingestion/sources/registry.ts` introduces a compile-time exhaustive `Record<SourceKey, SourceStrategy<S>>` map:

```mermaid
flowchart LR
  Pipeline[production-pipeline.ts] --> Registry[sources/registry.ts]
  FeedRunner[ingestion/run-feed.ts] --> Registry
  Registry --> Jobicy[jobicyStrategy]
  Registry --> Himalayas[himalayasStrategy]
  Registry --> Greenhouse[greenhouseStrategy]
  Registry --> Ashby[ashbyStrategy]
  Greenhouse --> Matcher[sources/keyword-match.ts]
  Ashby --> Matcher
```

Each `SourceStrategy<S extends SourceKey>` encapsulates all source-specific policy and behavior behind one explicit interface:

```ts
export interface SourceStrategyContext<S extends SourceKey> {
  readonly input: FeedPageInput<S>;
  readonly get: SourceGet;
  readonly inspectPage: (page: {
    jobs: readonly unknown[];
    next: PageCursor | null;
  }) => StopCode | null;
  readonly fetchDetail?: SourceGet | undefined;
  readonly remainingDetailFetches?: number | undefined;
}

export interface SourceStrategy<S extends SourceKey> {
  readonly key: S;
  readonly commitMode: 'inline' | 'deferred_batches';
  readonly failIfAllBoardsSkipped: boolean;
  readonly maxDetailFetches?: (settings: SettingsFor<S>) => number;
  expectedItems(settings: SettingsFor<S>): number;
  isAllowedTarget(
    settings: SettingsFor<S>,
    target: { source: SourceKey; phase: 'feed' | 'status'; url: URL },
  ): boolean;
  applyPrefilter?(
    settings: SettingsFor<S>,
    prefilter: WorkerJobConfig['prefilter'],
  ): SettingsFor<S>;
  readPage(context: SourceStrategyContext<S>): Promise<PageResult>;
}
```

- **Exhaustiveness:** TypeScript enforces that every `SourceKey` in `@job-scout/core` has a registered strategy in `SOURCE_STRATEGIES`.
- **Zero behavior change for existing sources:** `jobicy`, `himalayas`, and `greenhouse` wrap their existing `read*Page` functions, `isAllowedTarget` checks, and Greenhouse's `mergeGreenhousePrefilter` / `maxDetailFetches` behavior verbatim.
- **Fast future onboarding:** Adding the next ATS source (e.g. Lever) only requires declarative schemas in `core`/`firestore` + one self-contained `sources/<name>*.ts` strategy registered in `registry.ts`.

### Affected modules

| Package / App        | Files to add or update                                                                                                                                                                                                                                                                                                                           | Role                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/core`      | `src/ingestion/attempt.ts`, `src/ingestion/observation.ts`, `src/ingestion/run-contracts.ts`, `src/ingestion/source-settings.ts`, `src/worker-config.ts`, `src/index.ts`, plus unit tests                                                                                                                                                        | Add `'ashby'` to `sourceKeySchema`, `externalId` validation, `sourcePolicySchema`, `sourceSettingsSchema`, `workerJobConfigSchema`, export new schemas |
| `packages/firestore` | `src/ingestion/documents.ts`, `src/ingestion/attempt-repository.ts`, `src/ingestion/fence.ts`, plus tests                                                                                                                                                                                                                                        | Register `'ashby'` in `SOURCES`/`MAX_RECORDS`, reject `phase: 'status'`, default missing `retainedCounts.ashby` (`0`) & `deletionGaps.ashby` (`false`) |
| `apps/worker`        | `src/ingestion/config.ts`, `src/ingestion/sources/keyword-match.ts`, `src/ingestion/sources/registry.ts`, `src/ingestion/sources/ashby-wire.ts`, `src/ingestion/sources/ashby-filter.ts`, `src/ingestion/sources/ashby-vacancy.ts`, `src/ingestion/sources/ashby.ts`, `src/ingestion/run-feed.ts`, `src/production-pipeline.ts`, plus unit tests | Strategy registry refactor + Ashby strategy implementation + SSRF & prefilter wiring                                                                   |
| `docs`               | `docs/architecture.md`, `docs/roadmap.md`                                                                                                                                                                                                                                                                                                        | Document Strategy registry and Ashby source after completion                                                                                           |

## Contracts, data and state

### 1. Core Zod contracts (`packages/core`)

- `sourceKeySchema`: `z.enum(['jobicy', 'himalayas', 'greenhouse', 'ashby'])`.
- `sourcePolicySchema`:
  - `retention`: add `'ashby_curated'` mapped to `EXPECTED_RETENTION.ashby = 'ashby_curated'`.
  - `isOfficialReference('ashby', reference)`: allow only `developers.ashbyhq.com`, `www.ashbyhq.com`, `ashbyhq.com`, `jobs.ashbyhq.com`, `api.ashbyhq.com`.
  - Preserve `scope: 'private_local'`, `export: 'blocked'`, `ai: 'blocked'`.
- `ashbyBoardNameSchema`:
  ```ts
  export const ashbyBoardNameSchema = z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
    .refine((value) => !value.includes('..'), {
      error: 'Ashby board name must not contain path traversal segments',
    });
  ```
- `ashbyFiltersSchema`:
  - `boards`: unique array of `ashbyBoardNameSchema` (`min(1).max(100)`).
  - Optional `departmentIncludeKeywords` (max 32), `departmentExcludeKeywords` (max 32), `locationIncludeKeywords` (max 64), `titleIncludeKeywords` (max 64), `titleExcludeKeywords` (max 100) — all `nonblankText(64)`.
- `ashbyBudgetsSchema`:
  - `maxPages: positiveInt.max(100)`
  - `maxRecords: positiveInt.max(2_500)`
  - `maxFeedAttempts: positiveInt.max(200)`
  - `maxStatusAttempts: z.literal(0)`
  - `maxAttempts: positiveInt.max(200)`
  - `maxFeedBodyBytes: positiveInt.max(8 * MEBIBYTE)` (resolved owner decision: 8 MiB ceiling)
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
  - Cross-field `.refine(...)` matching Greenhouse (`feedElapsedMs <= maxElapsedMs`, `maxFeedAttempts <= maxAttempts`, `maxFeedBodyBytes <= maxFeedBytes`, `maxFeedBytes <= maxBytes`).
- `sourceSettingsSchema`: add discriminated union member:
  - `source: z.literal('ashby')`
  - `hostname: z.literal('api.ashbyhq.com')`
  - `feedEndpoint: z.literal('https://api.ashbyhq.com/posting-api/job-board')`
  - `filters: ashbyFiltersSchema`
  - `budgets: ashbyBudgetsSchema`
- `workerJobConfigSchema.sources`: add `ashby: createWorkerSourceEntrySchema('ashby').optional()` and include `sources.ashby?.enabled === true` in the at-least-one-enabled refinement.

### 2. Firestore compatibility (`packages/firestore`)

- Update `SOURCES = ['jobicy', 'himalayas', 'greenhouse', 'ashby'] as const` and `MAX_RECORDS.ashby = 2_800`.
- Reject `phase: 'status'` for `'ashby'` alongside `'himalayas'` and `'greenhouse'`.
- In `ingestionControl/worker` reader (`packages/firestore/src/ingestion/documents.ts`), default missing `retainedCounts.ashby` to `0` and `deletionGaps.ashby` to `false` (exact same backward-compatibility pattern used for `greenhouse`).
- Zero new Firestore collections or composite indexes.

### 3. Ashby wire decoding, filtering, and normalization (`apps/worker`)

- **Request:** `GET ${settings.feedEndpoint}/${boardName}` (`https://api.ashbyhq.com/posting-api/job-board/<boardName>`, no query string).
- **Wire envelope (`ashby-wire.ts`):**
  - Parses JSON object containing `jobs: unknown[]` (rejects non-object or non-array `jobs` as `invalid_envelope`).
  - Drops jobs where `isListed === false` before filtering and normalization.
  - Evaluates `matchesAshbyFilter(job, compiledFilters)` on each listed job.
  - Slices surviving jobs to `remainingItems` and computes `next` page cursor (`currentPage < boards.length ? { kind: 'page', value: currentPage + 1 } : null`).
- **Pre-ingestion filter (`ashby-filter.ts` + shared `keyword-match.ts`):**
  - Extract pure `normalizeForTokenMatch`, `normalizeKeywords`, `hasTokenMatch` from `greenhouse-filter.ts` into `apps/worker/src/ingestion/sources/keyword-match.ts` (reused by both Greenhouse and Ashby).
  - Department matching checks `[job.department, job.team]` (non-blank strings); fail-open when both are missing/blank.
  - Location matching checks `[job.location, ...secondaryLocations[].location]` (non-blank strings); fail-open when all are missing/blank.
  - Title matching checks `job.title` against `titleExcludeKeywords` and `titleIncludeKeywords` (no-op when omitted/empty).
- **Normalization (`ashby-vacancy.ts`):**
  - `id`: non-blank string (max 128 chars, trimmed) → `externalId = "${boardName}:${id}"` (bounded to `VacancyIdentity.externalId` max length).
  - `title`: required non-blank text (`invalid_required_text` if invalid).
  - `application.destination`: validate `job.jobUrl` first; if absent/invalid, fall back to `job.applyUrl` (resolved owner decision). Must pass `httpsUrlSchema`; otherwise reject item with `unsafe_listing_url`. Maps to `{ kind: 'employer_ats', url }` and `origin.listingUrl = url`.
  - `employerName`: `boardName` (or `job.organizationName` if ever supplied as non-blank string, falling back to `boardName`).
  - `description`: if `typeof job.descriptionPlain === 'string' && job.descriptionPlain.trim().length > 0`, normalize plain text via `normalizeDescription(undefined, job.descriptionPlain)`; else if `typeof job.descriptionHtml === 'string'`, normalize HTML via `normalizeDescription(job.descriptionHtml, undefined)`; else `description_missing` diagnostic.
  - `locationText` & `workLocation`: combine unique non-blank strings from `job.location` and `job.secondaryLocations[].location` (joined with `'; '`); append `workplaceType` only if present and not already included, or preserve as `locationText` / `{ kind: 'wording', text }`. Never convert `isRemote` or `workplaceType` into Germany/contractual remote eligibility.
  - `postingLanguage`: `{ kind: 'unknown' }`.
  - `publishedAt`: parse ISO datetime with offset (`z.iso.datetime({ offset: true })`); record `invalid_publication_date` if supplied but unparseable.
  - `applicationEmail` / `generalContactEmail`: `null`.

## Reliability, security and resource use

- **SSRF boundary (`ashbyStrategy.isAllowedTarget`):**
  - Requires `source === 'ashby'`, `phase === 'feed'`, `url.origin === 'https://api.ashbyhq.com'`, `url.search === ''`, and `url.pathname === '/posting-api/job-board/' + token` for an exact `token` in `settings.filters.boards`.
  - Redirects remain disabled in `createHttpAttempt`; private/link-local IP blocking remains enforced.
- **Fault isolation:**
  - `ISOLATED_ERRORS` (`http_error`, `provider_unavailable`, `invalid_envelope`, `invalid_media_type`, `body_limit`, `timeout`, `transport`) skip only the failing board (`ok: true`, `returnedCount: 0`, `skippedBoardError`, advances `next` cursor).
  - Fatal/control errors (`cancelled`, `deadline_exceeded`, `access_denied`, `rate_limit`) abort the feed pass.
  - If all boards in a run are skipped (`boardHealth.succeeded === 0 && boardHealth.lastSkippedError !== null`), `run-feed.ts` finishes with `[boardHealth.lastSkippedError]` via `strategy.failIfAllBoardsSkipped === true`.
  - Individual malformed jobs produce per-item diagnostics without discarding valid sibling jobs on the same board.
- **Resource & Free Tier bounds:**
  - Sequential board fetch (`minRequestSpacingMs >= 1_000`), `maxFeedBodyBytes <= 8 MiB`, `maxFeedBytes <= 64 MiB`, `maxPages <= 100`, `maxRecords <= 2_500`.
  - `commitMode: 'deferred_batches'` commits observations in 20-item batches outside the zero-item opportunity hold (matching Greenhouse).
  - Pre-ingestion filtering + `workerConfig.prefilter` inheritance prevents irrelevant postings from consuming Firestore writes or Gemini RPD.
- **Explicit prohibitions:**
  - No new npm dependencies, no new Firestore indexes, no wildcard SSRF hosts, no real company board lists or real vacancy payloads in Git, no `policy.ai` schema mutation, no changes to `apps/web`, `packages/agent`, or `infra/terraform`.

## Implementation phases

### Phase 1: Core contracts & Firestore compatibility (Slice 1)

- **Goal and affects:** Add `'ashby'` schema contracts to `packages/core` and backward-compatible persistence support to `packages/firestore`.
  - `packages/core/src/ingestion/attempt.ts`
  - `packages/core/src/ingestion/source-settings.ts`
  - `packages/core/src/worker-config.ts`
  - `packages/core/src/index.ts`
  - `packages/firestore/src/ingestion/documents.ts` (and `attempt-repository.ts` / status phase guard)
- **Dependencies:** Approved PRD Revision 1 (Done).
- **Tasks:**
  1. Add `'ashby'` to `sourceKeySchema`, `EXPECTED_RETENTION`, `isOfficialReference`, `sourcePolicySchema.retention`, `ashbyBoardNameSchema`, `ashbyFiltersSchema`, `ashbyBudgetsSchema`, and `sourceSettingsSchema`.
  2. Add `ashby` to `workerSourcesSchema` in `worker-config.ts` and export new Ashby schemas from `packages/core/src/index.ts`.
  3. Update `packages/firestore` `SOURCES`, `MAX_RECORDS`, status-phase rejection, and backward-compatible `ingestionControl` defaults (`retainedCounts.ashby = 0`, `deletionGaps.ashby = false`).
- **Tests and documentation:**
  - Unit tests in `packages/core/src/ingestion/source-settings.test.ts` and `packages/core/src/worker-config.test.ts`.
  - Unit/integration tests in `packages/firestore/src/ingestion/` verifying legacy `ingestionControl` reads and `'ashby'` status-phase rejection.
- **Done when:** AC-01 and AC-02 pass with `pnpm check`, `pnpm build`, and `pnpm lint:architecture` green.

### Phase 2: Pluggable Source Strategy Registry & Ashby Strategy (Slice 2)

- **Goal and affects:** Refactor worker source dispatch to a typed `SourceStrategy` registry and plug in the `ashby` strategy end-to-end.
  - `apps/worker/src/ingestion/config.ts`
  - `apps/worker/src/ingestion/sources/keyword-match.ts` (extracted pure matcher shared by Greenhouse & Ashby)
  - `apps/worker/src/ingestion/sources/greenhouse-filter.ts` (reuse `keyword-match.ts`)
  - `apps/worker/src/ingestion/sources/ashby-filter.ts`
  - `apps/worker/src/ingestion/sources/ashby-wire.ts`
  - `apps/worker/src/ingestion/sources/ashby-vacancy.ts`
  - `apps/worker/src/ingestion/sources/ashby.ts`
  - `apps/worker/src/ingestion/sources/registry.ts`
  - `apps/worker/src/ingestion/run-feed.ts`
  - `apps/worker/src/production-pipeline.ts`
  - `docs/architecture.md`, `docs/roadmap.md`
- **Dependencies:** Phase 1 merged or on same feature branch.
- **Tasks:**
  1. Extend `EffectiveSourceSettings` and `resolveSourceSettings` in `apps/worker/src/ingestion/config.ts` for `'ashby'`.
  2. Extract shared pure token-matching helpers into `sources/keyword-match.ts` and update `greenhouse-filter.ts` to reuse them (zero behavior change).
  3. Implement `ashby-filter.ts`, `ashby-wire.ts`, `ashby-vacancy.ts`, and `ashby.ts` (`readAshbyPage` + `ashbyStrategy`).
  4. Introduce `sources/registry.ts` (`SourceStrategy`, `SOURCE_STRATEGIES`, `getSourceStrategy`) registering `jobicy`, `himalayas`, `greenhouse`, and `ashby`.
  5. Replace hardcoded source `if/else` chains in `run-feed.ts` and `production-pipeline.ts` (`isAllowedTarget`, `applyPrefilter`, `SOURCE_ORDER`) with `getSourceStrategy(source)`.
  6. Update `docs/architecture.md` and `docs/roadmap.md`.
- **Tests and documentation:**
  - New `apps/worker/src/ingestion/sources/ashby-feed.test.ts` covering AC-03, AC-04, AC-05.
  - Updated `apps/worker/src/production-pipeline.test.ts` covering AC-06 (SSRF allow/deny matrix + `workerConfig.prefilter` merge for Ashby + registry dispatch).
  - Updated `apps/worker/src/screening/deduplication.test.ts` covering AC-07 (`ashby` `employer_ats` preference over aggregator with `alsoSeenOn`).
  - Existing `jobicy`, `himalayas`, `greenhouse` test suites remain 100% green proving zero regression from the registry refactor.
- **Done when:** AC-03 through AC-07 pass, all existing source tests remain green, `pnpm check`, `pnpm build`, and `pnpm lint:architecture` pass, and docs are synchronized.

## Traceability and unresolved decisions

### PRD-to-Phase traceability

| PRD Criterion | Phase   | Primary Files                                                                    | Evidence                      |
| ------------- | ------- | -------------------------------------------------------------------------------- | ----------------------------- |
| AC-01         | Phase 1 | `packages/core/src/ingestion/source-settings.ts`, `worker-config.ts`             | Core Zod unit tests           |
| AC-02         | Phase 1 | `packages/firestore/src/ingestion/documents.ts`, `attempt-repository.ts`         | Firestore unit/emulator tests |
| AC-03         | Phase 2 | `apps/worker/src/ingestion/sources/ashby.ts`, `ashby-wire.ts`, `ashby-filter.ts` | `ashby-feed.test.ts`          |
| AC-04         | Phase 2 | `apps/worker/src/ingestion/sources/ashby-vacancy.ts`                             | `ashby-feed.test.ts`          |
| AC-05         | Phase 2 | `apps/worker/src/ingestion/sources/ashby.ts`, `run-feed.ts`                      | `ashby-feed.test.ts`          |
| AC-06         | Phase 2 | `apps/worker/src/ingestion/sources/registry.ts`, `production-pipeline.ts`        | `production-pipeline.test.ts` |
| AC-07         | Phase 2 | `apps/worker/src/screening/deduplication.ts`                                     | `deduplication.test.ts`       |

### Complexity justification (KISS and YAGNI)

- **Retained: typed `SourceStrategy` registry (`sources/registry.ts`).**
  - _Simpler alternative considered:_ Adding a 4th `if/else` branch for `'ashby'` across `run-feed.ts` and `production-pipeline.ts`.
  - _Why retained:_ With 4 sources now (`jobicy`, `himalayas`, `greenhouse`, `ashby`) and `lever` next on the roadmap, hardcoded branching already causes 6+ scattered edits per source and risks missing an SSRF or prefilter hook. A plain `Record<SourceKey, SourceStrategy>` object literal (~40 lines) gives compile-time exhaustiveness and one-file onboarding with zero runtime reflection, zero DI container, and zero new dependencies.
- **Retained: shared `keyword-match.ts` helper (~30 lines).**
  - _Why retained:_ Avoids duplicating Unicode token-boundary normalization between Greenhouse and Ashby filters while keeping each source's field-extraction logic separate.
- **Rejected:** Dynamic plugin loading, abstract base classes, generic multi-step detail-fetch DSL, or unifying `packages/core` source schemas into a dynamic registry (Core's Zod discriminated union already provides strict compile-time safety and clear error messages).

### Unresolved decisions

None — all open questions from PRD Revision 1 were resolved by the owner on 2026-12-31. No new ADR is required because the Strategy registry stays internal to `apps/worker/src/ingestion/sources/` and preserves all existing package boundaries and contracts.
