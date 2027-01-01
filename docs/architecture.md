# Architecture

JobScout uses one pnpm workspace with two deployment artifacts. Next.js App Router serves the shell and HTTP health route. The Worker validates configuration, checks Firestore reachability with a deadline, terminates the client, and exits. The separate Worker ingestion CLI supports bounded Jobicy fixture preview and a persistent fixture pass with fenced Firestore receipts and recovery. The Agent bootstrap exercises a single-vacancy screening contract with a scripted double. Real model and source composition remain planned.

```mermaid
flowchart LR
  subgraph Current
    Web[Next.js and Material UI shell]
    Worker[Finite Node.js Worker]
    C[Core Zod contracts]
    F[Firestore server adapter]
    A[Agent provider boundary]
    E[Local Firestore Emulator]
    D[Deterministic model double]
    Web --> C
    Worker --> C
    Worker --> F
    F --> C
    A --> C
    F --> E
    A --> D
  end
  subgraph Planned
    Run[Cloud Run Service and Jobs]
    Scheduler[Cloud Scheduler]
    DB[Firestore Standard Native Mode]
    API[Permitted vacancy APIs and feeds]
    Models[Configured AI providers]
    JobFlow[JobFlow export]
  end
  Run -. hosts .-> Web
  Run -. hosts .-> Worker
  Scheduler -. triggers .-> Run
  Worker -. authorized source composition .-> API
  Worker -. screening .-> A
  F -. production .-> DB
  A -. model adapter .-> Models
  Web -. human export .-> JobFlow
```

Apps may use shared packages only through exported root entry points and may not import each other's modules. Agent and Firestore depend only on Core among workspace packages. Core contains domain rules and Zod schemas, with no infrastructure or UI SDKs. Source-mode Node and Vitest consume TypeScript entry points, and production builds consume compiled ESM. TypeScript resolves intra-module imports using the layer tsconfig, including the Web's `@/` alias and NodeNext package resolution. The architecture check inspects source import/export expressions, literal dynamic imports, type imports, and reference directives under the five `src` roots. Cycles include type links. Framework configuration, generated files, deployment artifacts, and dependency internals are outside this source graph. The package-manager and build checks independently exercise exports and manifests.

All runtime entry points validate the environment. Local and test use synthetic projects and Firestore Emulator, with loopback required for seed and reset. Production rejects emulator settings, mock auth/providers, and demo IDs. Use server-only data and configuration, validate external boundaries and treat vacancy descriptions and model results as untrusted. See [local development](local-development.md) and [decisions](decisions/README.md).

The planned Cloud Run deployment uses one initial production project, distinct least-privilege service identities, Secret Manager and WIF. Select the region and verify quotas, availability and billing before provisioning. Jobs have finite work and durable pending state. Idle services can scale to zero.

## Worker stabilization (PR 3): registration batching, multi-slot claims, and rate-limit concurrency

To reduce Firestore read/write amplification and wall-clock latency during full Jobicy ranking sessions:

- **Command-scoped registration caching:** During `registerWork` batches inside a single lease (`lease.token:lease.generation`), Firestore caches invariant command-scoped reads (`screeningOwners`, `ingestionControl`, and `sources/jobicy`) while continuing to read per-vacancy authority (`screeningSourceAuthority`), vacancy records, inventory slots, and `screeningWork` documents fresh on every call. Mid-batch source retirement (`state: 'unavailable'` or `source_retirement_pending`) still fails closed immediately, and any owner mutation invalidates the cached lease snapshot.
- **Bounded multi-slot `screeningOwners.claimed`:** `screeningOwners.claimed` accepts `null`, a legacy single claim object, or a bounded array of active claims keyed by unique `attemptId` (capped at `screeningLimits.maxConcurrency`). Serialization stays backward-compatible (`0` claims → `null`, `1` claim → single object, `2..maxConcurrency` claims → array). Concurrent `rankingDecisionsVersion` reservations use higher transaction retry headroom, and `abandon()` / `close()` executes all Firestore reads before all writes to accumulate `screeningQuota` refunds per `scopeId` atomically without losing credits or drifting `.jobscout-first-test-ledger`.
- **Rate-limit-aware concurrency pool:** `apps/worker/src/screening/rate-limit-pacer.ts` (`createRateLimitPacer`) enforces `maxConcurrency`, sliding-window `RPM`/`RPS`, estimated input+output `TPM`, and `RPD` headroom with injected clock, wait, and jitter. `source-ranking.ts` dispatches eligible Gemini Decision 2 candidates through a bounded worker pool gated by the pacer. On HTTP `429` / `RESOURCE_EXHAUSTED`, it applies jittered exponential backoff honoring `Retry-After` / `nextEligibleAtMs`, temporarily reduces effective concurrency (recovering gradually after consecutive successes), and reports PR 1 diagnostic codes (`quota_cooldown` / `command_deadline_exceeded`) without dropping vacancies.

## Approved Early M3 design

The first useful release is one finite manual private Jobicy session with a qualified free model and actual owner profile, durable per-item results and one complete historical Markdown report. Ordinary documented Jobicy work uses standing source settings after initial owner activation. Feed cooldown can skip fetching without suppressing eligible stored processing.

Issue #45 implements the controlled-offline Gemini Decision 2 Variant B singleton. Core reuses the minimized renderer, maps exact sentence spans and owns the versioned Decisions contracts. Agent sends one guarded REST POST carrying one vacancy and five typed questions to the controlled TLS fixture. Worker binds the synthetic campaign and project meter, runs bounded attempts and projects an attributable trace for independent scoring. Firestore reconstructs the exact POST from one immutable input and compact span map, then extends the existing journal, allowance and fenced settlement with a distinct Gemini discriminator. [Controlled Gemini entry](local-development.md#gemini-decision-2-variant-b)

Issue #47 connects the Gemini singleton to retained Jobicy fixture vacancies. Worker
pages through the bounded #9 inventory in document-ID order and executes opportunities
sequentially. Firestore verifies the current row, ingestion control, policy fingerprint
and applied fixture status in the dependent transaction. Provider checked time supplies
the 24-hour freshness deadline. Feed presence and omission supply no status evidence.

Source-qualified work keys separate source analysis from synthetic campaigns. The
current applicability binds a retained member and revision to its work. A compatible
revision can update applicability after the transaction reprojects the current
segments and facts. The accepted participation, input, span map, settlement proof and
exact request witness remain with the generating work.

A bounded per-member inventory holds the current analysis and one predecessor with
exact derivative references. Expiry and terminal authority suppress visibility before
cleanup. Cleanup records its erasure keys in the transaction that removes them, then
independently verifies absence before discarding discovery. The original source
retention cutoff survives feed replay. A bounded authority scan removes orphaned
fixture evidence after the source row disappears. The existing quota ledger preserves
physical debits and uncertain liability across retry, retirement and erasure.
[Offline source-bound invocation](local-development.md#offline-source-bound-ranking)

Issue #49 adds a bounded Firestore read for the complete admitted fixture view.
It reconciles retained counts and binds the report generation to current source
policy, exact retained records, freshness dispositions and rank inventory.
Worker reuses the accepted rank and evidence read to build a single private
Markdown snapshot with ranked and unranked entries. A separate local publisher
rechecks the generation and cleanup, then links the verified private stage
atomically to its session filename. Task L composes this publisher with committed
Jobicy status and one local foreground session. It preserves compatible work,
durable quota and a separate publication reserve. The first-test target uses its
own persistent demo dataset and explicit private activation. [Private Markdown report](local-development.md#offline-private-markdown-report) · [Foreground entry](local-development.md#manual-foreground-jobicy-session)

Issue #41 shipped controlled synthetic GPT-OSS `ranking-v1` through the durable evaluation CLI. Preserve that ADK execution, categorical v1–v3 paths, historical evaluators, receipts and frozen evidence. J (#10) supplies status for L. After L, one bounded private Jobicy test may proceed with verified source permission, Free access with billing disabled, acceptable data handling, quota continuity and explicit owner activation. Formal Q and the three later source-coverage measurements retain their separate evidence requirements. S/K retain deferred source-specific physical lifecycle. [Revision 8 PRD](m3-early-ranking-prd.md) · [Technical plan](m3-early-ranking-technical-plan.md) · [Historical local ranking entry](local-development.md#controlled-offline-early-m3-singleton-ranking)

## Direct Cloud Run ranking path (ADR-008)

PR #62 introduced a simplified direct ranking pipeline (`JOBSCOUT_DIRECT_RANKING=1` in `apps/worker/src/manual-foreground/session.ts`) backed by `packages/firestore/src/screening/direct-rank-store.ts` (`screeningJobLocks`, `screeningDirectRanks`, `screeningDailyQuota`), `apps/worker/src/screening/direct-ranking.ts`, and Zod-validated env settings in `apps/worker/src/screening/runtime-settings.ts`. See [ADR-008](decisions/008.md) for the rationale, measured 100-vacancy results, and the follow-up removal plan for the legacy 6-step ledger and M2/M3 harnesses.

## Production Cloud Run Job worker entrypoint (Issue #70)

`apps/worker/src/main.ts` -> `apps/worker/src/worker.ts` -> `apps/worker/src/production-pipeline.ts` implements the stateless Cloud Run Job execution path without touching the local `pnpm foreground` workflow (`apps/worker/src/manual-foreground/*`):

- **Mode separation:**
  - `JOBSCOUT_PROVIDER_MODE=offline` (`local` / `test`): keeps the safe bootstrap check (`worker.bootstrap`, `processedVacancies: 0`, zero external HTTP/AI calls, exit `0`).
  - `JOBSCOUT_PROVIDER_MODE=live_integration` (`production`): executes one bounded ingestion + deduplication + ADR-008 direct ranking pass.
- **Fail-closed startup validation:** Validates `loadRuntimeConfig(env)` (rejecting `FIRESTORE_EMULATOR_HOST`, `demo-` project IDs, and `JOBSCOUT_MOCK_AUTH=true` in production), `loadScreeningRuntimeSettings(env)`, and `loadWorkerJobEnv(env)` (requiring non-blank `GEMINI_API_KEY`, single-segment `JOBSCOUT_WORKER_CONFIG_DOC` matching `^[a-z0-9][a-z0-9_-]{0,63}$`, and `JOBSCOUT_WORKER_DEADLINE_MS` in `60_000..3_300_000`) before touching Firestore or external APIs.
- **Firestore collections (`packages/firestore/src/worker-store.ts`):**
  - `workerConfig/<docId>` (default `workerConfig/active`): Zod-validated `WorkerJobConfig` (`schemaVersion: 1`, `datasetId`, `scopeId`, `CandidateProfileV1`, and enabled permitted `jobicy` / `himalayas` / `greenhouse` / `ashby` / `lever` source settings + non-expired `SourcePolicy`).
  - `workerRuns/<runId>`: non-sensitive execution summary (`runId`, `datasetId`, `scopeId`, `startedAt`, `endedAt`, `status`, `sources`, `fetchedCount`, `deduplicatedCount`, `rankedCount`, `reusedCount`, `unrankedCount`, `verdictCounts`, `interrupted`, `errorCode`). Neither logs nor `workerRuns` ever persist `GEMINI_API_KEY`, raw prompts, raw vacancy descriptions, or candidate profile text.
  - `listActiveDatasetCandidates` reads active ingested vacancies for `datasetId` via `ingestionControl/worker`, `ingestionSources/*`, and `ingestionVacancies` ordered by document ID with zero composite indexes and no emulator-only `ScreeningTarget` dependency.
- **Graceful `SIGTERM` (`143`):** `main.ts` registers a `SIGTERM` handler that calls `AbortController.abort(143)` instead of exiting immediately, allowing `runDirectRanking` to release `screeningJobLocks`, persist best-effort interrupted telemetry, terminate the Firestore client, and exit with status `143`.

## M5 Phase 1 Terraform worker infrastructure (Issue #72)

`infra/terraform` defines the offline-tested infrastructure blueprint for the production Cloud Run Job worker (`apps/worker`) without executing live GCP provisioning:

- **Files:** flat, single-responsibility configuration (`apis.tf`, `storage.tf`, `iam.tf`, `worker.tf`, `outputs.tf`, plus validated inputs in `variables.tf`).
- **Free-Tier-first controls:** Artifact Registry `job-scout` cleanup deletes untagged images and retains at most `var.artifact_registry_keep_count` (default `2`) tagged versions; Firestore `(default)` uses `FIRESTORE_NATIVE` with `DELETE_PROTECTION_ENABLED`, zero composite indexes, and no TTL policy; Cloud Run Job `job-scout-worker` runs with `task_count = 1`, `max_retries = 0`, `timeout = "2400s"`, `1` vCPU, and `512Mi` memory; Cloud Scheduler `job-scout-worker-daily` (`0 7 * * *`, `Europe/Berlin`) defaults to `paused = true`.
- **Security & identity:** dedicated service accounts (`job-scout-worker`, `job-scout-scheduler`, `job-scout-ci`), resource-level `secretAccessor` on `gemini-api-key` (container only, no secret version in Terraform), resource-level `run.invoker` on `job-scout-worker`, repo-level `artifactregistry.writer` on `job-scout`, and GitHub Actions WIF restricted by `assertion.repository == var.github_repository`. Zero static SA keys, primitive roles, or `allUsers` bindings.
- **Deferred scope:** `apps/web` Cloud Run Service (M4), remote GCS state backend, logging/monitoring policies, billing budget alerts, and all live `terraform plan`/`apply` operations remain deferred until owner authorization and GCP project creation. See [Terraform README](../infra/terraform/README.md).

## Curated Greenhouse job board source (Phase 1, Phase 2 & Phase 2.1)

Greenhouse adds direct employer ATS ingestion alongside `jobicy` and `himalayas` without introducing new npm dependencies, Firestore composite indexes, or Terraform changes:

- **Core contracts (`packages/core`):** Extends `sourceKeySchema` with `'greenhouse'`, validates `externalId` as `<boardToken>:<jobId>`, adds `'greenhouse_curated'` retention (keeping `policy.ai: 'blocked'` and `policy.export: 'blocked'`), and defines `greenhouseFiltersSchema` (unique validated board tokens plus optional `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, and `titleExcludeKeywords`), `greenhouseBudgetsSchema` (`maxPages <= 100`, `maxRecords <= 2_500`, `maxRetries: 1`, `minRequestSpacingMs >= 1_000`, `maxStatusAttempts: 0`, optional `maxDetailFetches <= 500`), `workerJobConfigSchema.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`), and `workerRunSummarySchema.prefilteredCount` (`.default(0)`).
- **Firestore compatibility (`packages/firestore/src/ingestion/*`):** Rejects `phase: 'status'` for `'greenhouse'` (mirroring `'himalayas'`) and defaults missing `retainedCounts.greenhouse` and `deletionGaps.greenhouse` to `0` and `false` when reading pre-existing `ingestionControl` documents.
- **Two-step adapter & SSRF boundary (`apps/worker/src/ingestion/sources/greenhouse*.ts`, `run-feed.ts`, `production-pipeline.ts`):** Reuses the sequential `FeedSourceAdapter` page cursor (1 page = 1 board) using a dedicated two-step strategy:
  1. Fetches the lightweight department index `GET /v1/boards/<token>/departments` through durable `get` with per-board fault isolation, flattening `departments[].jobs`, deduplicating multi-department jobs by positive integer `job.id`, merging distinct real department names, and treating `id: null`, blank names, or `"No Department"` as unassigned (fail-open for `departmentIncludeKeywords`).
  2. Evaluates each entry in `greenhouse-filter.ts` using token-boundary-safe normalized matching (no user regex/ReDoS) for `departmentIncludeKeywords` (fail-open on missing/empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on missing/blank, supporting multi-location strings), `titleIncludeKeywords` (no-op when omitted/empty), and `titleExcludeKeywords`.
  3. Fetches `GET /v1/boards/<token>/jobs/<numericId>` only for surviving entries lacking inline `content`, capped across boards by `maxDetailFetches` (default `300`), via injected `fetchDetail` backed by `deps.attempt` (reusing `createHttpAttempt` SSRF/TLS/DNS/timeout/body-limit guards without per-job Firestore attempt journal writes). Single-job failures (`404`, `5xx`, timeout, invalid JSON) skip only that job while fatal/control errors still abort.
  - `isAllowedTarget` restricts feed requests to `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/departments` and `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs/<numericId>` (`^[1-9]\d{0,18}$`) with redirects disabled.
  - Before Greenhouse ingestion starts, `production-pipeline.ts` merges `workerConfig.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`) as a deduplicated union into Greenhouse's effective index filters so global prefilter rules drop ineligible Greenhouse jobs before detail fetches and Firestore writes.
- **Cross-source deduplication & pre-ranking filter (`apps/worker/src/screening/deduplication.ts`, `prefilter.ts`):** Deduplication prefers `destination.kind === 'employer_ats'` over `'aggregator'` when a non-missing description is present (`hasDescription && kind === 'employer_ats'` adds `1_500_000` to `qualityScore`), preserves `alsoSeenOn` provenance, and prevents missing-description `employer_ats` records from overriding full-description aggregator records. `prefilterCandidates` runs after `deduplicateByVacancy` and before `runDirectRanking` across all sources using token-boundary-safe matching (`titleIncludeKeywords`, `titleExcludeKeywords`, fail-open `locationIncludeKeywords`) and records `prefilteredCount` in `workerRuns`.
- **Data hygiene:** Curated board token lists live outside Git in Firestore `workerConfig/active`; repository tests and docs use synthetic tokens (such as `acmecloud`). See [Phase 1 PRD](greenhouse-source-prd.md), [Phase 1 technical plan](greenhouse-source-technical-plan.md), [Phase 2 PRD](greenhouse-phase2-prefilter-prd.md), and [Phase 2 technical plan](greenhouse-phase2-prefilter-technical-plan.md).

## Pluggable `SourceStrategy` registry & per-strategy folder layout

`apps/worker/src/ingestion/sources/registry.ts` maps every `SourceKey` in `@job-scout/core` to a typed `SourceStrategy<S>` entry (`jobicy`, `himalayas`, `greenhouse`, `ashby`, `lever`) so `run-feed.ts` and `production-pipeline.ts` contain no per-source `if/else` dispatch branches for `isAllowedTarget`, `applyPrefilter`, `expectedItems`, `commitMode`, or `readPage`.

Shared cross-source modules (`registry.ts`, `candidate-filter.ts`, `keyword-match.ts`) live at the root of `apps/worker/src/ingestion/sources/`, while each source strategy lives in its own subfolder: `sources/{jobicy,himalayas,greenhouse,ashby,lever}/`.

- **Shared token matching (`apps/worker/src/ingestion/sources/keyword-match.ts`):** Pure Unicode token-boundary normalization and keyword matching reused by `candidate-filter.ts` and all strategy filters.
- **Ashby single-step board adapter (`apps/worker/src/ingestion/sources/ashby/`):**
  - Reuses the sequential `FeedSourceAdapter` page cursor (1 page = 1 board) fetching `GET https://api.ashbyhq.com/posting-api/job-board/<boardName>` with no query string and `commitMode: 'deferred_batches'`.
  - Excludes unlisted postings (`isListed === false`) before keyword filtering and normalization.
  - Applies token-boundary-safe `department`/`team`, primary + `secondaryLocations`, and `title` filters (fail-open when department/team or location values are missing/blank), inheriting `workerConfig.prefilter` as a deduplicated union via `ashbyStrategy.applyPrefilter`.
  - Normalizes surviving jobs with `externalId = "${boardName}:${job.id}"`, `jobUrl` → `applyUrl` fallback as `employer_ats`, `descriptionPlain` → sanitized `descriptionHtml` fallback (marking `description_missing` when neither is present), combined unique location wording (never inferring Germany/contractual remote eligibility from `isRemote` or `workplaceType`), and `postingLanguage: { kind: 'unknown' }`.
  - Isolates per-board errors (`404`, `5xx`, timeout, `body_limit`, `invalid_media_type`, `invalid_envelope`, `transport`) via `skippedBoardError` while aborting on fatal/control errors and failing the source when all boards are skipped (`failIfAllBoardsSkipped: true`). Malformed individual job items produce per-item diagnostics without discarding valid siblings.
- **SSRF boundary (Ashby):** `ashbyStrategy.isAllowedTarget` allows only `https://api.ashbyhq.com/posting-api/job-board/<configuredBoardName>` with an empty query string and redirects disabled.
- **Data hygiene (Ashby):** Curated Ashby board lists live outside Git in Firestore `workerConfig/active`; repository tests use synthetic tokens (`acme-cloud`, `example.io`). See [Ashby PRD](ashby-source-prd.md) and [Ashby technical plan](ashby-source-technical-plan.md).

## Curated Lever job board source (Phase 4)

Lever adds direct employer ATS ingestion across both global (`api.lever.co`) and EU (`api.eu.lever.co`) regional Postings API instances without new npm dependencies, Firestore composite indexes, or Terraform changes:

- **Core contracts & Firestore compatibility (Slice 1):** Extends `sourceKeySchema` with `'lever'`, validates `externalId` as `<site>:<jobId>`, adds `'lever_curated'` retention (keeping `policy.ai: 'blocked'` and `policy.export: 'blocked'`), defines `leverSiteSchema`, `leverFiltersSchema` (`boards` and `euBoards` totaling `1..100` unique slugs plus optional keyword lists including `seniorityExcludeKeywords`), and `leverBudgetsSchema`. `packages/firestore` rejects `phase: 'status'` for `'lever'` and defaults missing `retainedCounts.lever` (`0`) and `deletionGaps.lever` (`false`) on legacy `ingestionControl/worker` reads.
- **Single-step global/EU adapter (`apps/worker/src/ingestion/sources/lever/`):**
  - `lever.ts` iterates configured global `boards` (`https://api.lever.co/v0/postings/<site>?mode=json`) followed by `euBoards` (`https://api.eu.lever.co/v0/postings/<site>?mode=json`) sequentially via `FeedSourceAdapter` page cursors (`commitMode: 'deferred_batches'`, `failIfAllBoardsSkipped: true`, per-board `ISOLATED_ERRORS`).
  - `lever-wire.ts` strictly decodes UTF-8 JSON top-level arrays (rejecting non-array payloads as `invalid_envelope` and advancing cleanly on empty `[]` boards).
  - `lever-filter.ts` delegates to `../candidate-filter.ts` (`categories.department`/`categories.team`, `categories.location`/`categories.allLocations`/`country`, `text`, `categories.level`) with fail-open semantics. `mergeBoardPrefilter` in `registry.ts` inherits all `workerConfig.prefilter` keyword lists, including `seniorityExcludeKeywords`.
  - `lever-vacancy.ts` builds composite descriptions from `descriptionPlain` (fallback sanitized `description`), `lists[]` (`text` + sanitized `content`), and `additionalPlain` (fallback sanitized `additional`) within the 64 KiB cap (`oversize_item` / `description_missing`), converts epoch-ms `createdAt` to UTC ISO `publishedAt` (`invalid_publication_date` when invalid), prefers `hostedUrl` with `applyUrl` fallback as `employer_ats`, skips `"unspecified"` `workplaceType`/location placeholders, and leaves unknown language/country/eligibility fields `{ kind: 'unknown' }` and emails `null`.
- **SSRF boundary (Lever):** `leverStrategy.isAllowedTarget` permits only exact configured `https://api.lever.co/v0/postings/<globalSite>?mode=json` and `https://api.eu.lever.co/v0/postings/<euSite>?mode=json` requests with redirects disabled, rejecting cross-region mismatches, unconfigured sites, and altered/extra query parameters.
- **Data hygiene:** Curated global/EU Lever site lists live outside Git in Firestore `workerConfig/active`; repository tests use synthetic `.example` fixtures. See [Lever PRD](lever-source-prd.md) and [Lever technical plan](lever-source-technical-plan.md).
