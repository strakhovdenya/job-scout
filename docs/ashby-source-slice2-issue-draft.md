# Ashby Source Slice 2: Pluggable SourceStrategy registry and Ashby feed strategy

## Context

Problem: `apps/worker/src/ingestion/run-feed.ts` and `apps/worker/src/production-pipeline.ts` currently dispatch sources through hardcoded `if/else` chains across 6 places, making every new API source invasive to wire. At the same time, JobScout needs a direct `employer_ats` Ashby adapter (`api.ashbyhq.com`) to expand remote EU/Germany/applied-AI engineering coverage.

Why it matters: Introducing a compile-time exhaustive `SourceStrategy` registry (`apps/worker/src/ingestion/sources/registry.ts`) decouples orchestration from individual APIs so Ashby — and future sources like Lever — plug in cleanly as self-contained strategies with their own SSRF allowlist, prefilter hook, and feed decoder.

After the task: `run-feed.ts` and `production-pipeline.ts` delegate source-specific behavior to `getSourceStrategy(source)` with zero regressions for `jobicy`, `himalayas`, and `greenhouse`; `ashbyStrategy` ingests curated Ashby boards with `isListed === false` exclusion, pre-ingestion keyword filtering (inheriting `workerConfig.prefilter`), `jobUrl`→`applyUrl` and `descriptionPlain`→`descriptionHtml` fallbacks, per-board fault isolation, strict SSRF allowlisting, and `employer_ats` deduplication preference.

Boundary: Covers `apps/worker/src/ingestion/` (`config.ts`, `run-feed.ts`, `sources/keyword-match.ts`, `sources/greenhouse-filter.ts`, `sources/registry.ts`, `sources/ashby*.ts`), `apps/worker/src/production-pipeline.ts`, their unit tests, and doc updates (`docs/architecture.md`, `docs/roadmap.md`). Does not alter `packages/core` or `packages/firestore` (Slice 1), `apps/web`, `packages/agent`, or Terraform.

Prohibitions: Do not change existing behavior of `jobicy`, `himalayas`, or `greenhouse`, allow redirects or wildcard SSRF hosts, ingest `isListed: false` jobs, infer Germany remote eligibility from `isRemote`/`workplaceType`, add npm dependencies, or commit real company board lists or personal data to Git.

Public contract: Follows [ashby-source-prd.md](ashby-source-prd.md) (Approved 2026-12-31, Revision 1) and [ashby-source-technical-plan.md](ashby-source-technical-plan.md) (Approved 2026-12-31, Revision 1), Phase 2: `SOURCE_STRATEGIES` exhaustively maps every `SourceKey` to a `SourceStrategy`, `readAshbyPage` normalizes listed surviving Ashby jobs with `externalId = "<boardName>:<job.id>"`, `jobUrl` (fallback `applyUrl`) as `employer_ats`, and `isAllowedTarget` allows only `https://api.ashbyhq.com/posting-api/job-board/<configuredBoardName>` with no query string.

## Affects

- `apps/worker/src/ingestion/config.ts`
- `apps/worker/src/ingestion/sources/keyword-match.ts`
- `apps/worker/src/ingestion/sources/greenhouse-filter.ts`
- `apps/worker/src/ingestion/sources/ashby-filter.ts`
- `apps/worker/src/ingestion/sources/ashby-wire.ts`
- `apps/worker/src/ingestion/sources/ashby-vacancy.ts`
- `apps/worker/src/ingestion/sources/ashby.ts`
- `apps/worker/src/ingestion/sources/ashby-feed.test.ts`
- `apps/worker/src/ingestion/sources/registry.ts`
- `apps/worker/src/ingestion/run-feed.ts`
- `apps/worker/src/production-pipeline.ts`
- `apps/worker/src/production-pipeline.test.ts`
- `apps/worker/src/screening/deduplication.test.ts`
- `docs/architecture.md`
- `docs/roadmap.md`

## Docs to Read

- `docs/ashby-source-prd.md`, `FR-03` through `FR-07` and `AC-03` through `AC-07`.
- `docs/ashby-source-technical-plan.md`, `SourceStrategy` registry design and Phase 2 tasks.
- `docs/engineering-standards.md`, readability, cohesion, and minimal diffs.

## Key Invariants

- INV-1 `SOURCE_STRATEGIES` is compile-time exhaustive over `SourceKey`; `run-feed.ts` and `production-pipeline.ts` contain no per-source `if/else` dispatch branches for `isAllowedTarget`, `applyPrefilter`, `expectedItems`, `commitMode`, or `readPage`.
- INV-2 `readAshbyPage` never ingests `isListed === false` jobs, isolates per-board failures (`404`, `5xx`, timeout, `body_limit`, invalid JSON) without aborting remaining boards, and isolates malformed individual job records via diagnostics without discarding valid sibling jobs.
- INV-3 `ashbyStrategy.isAllowedTarget` permits only `https://api.ashbyhq.com/posting-api/job-board/<configuredBoardName>` with empty query string and rejects unconfigured boards, extra path segments, query parameters, and other hosts.
- INV-4 `isRemote` and `workplaceType` are never converted into Germany/contractual remote eligibility; `postingLanguage` remains `{ kind: 'unknown' }`.

## Acceptance Criteria

- [ ] AC-1 [behavior] `readAshbyPage` iterates configured boards via page cursors, excludes `isListed === false` jobs, applies token-boundary-safe `department`/`team`, `location`+`secondaryLocations`, and `title` filters (fail-open on missing department/location), and normalizes surviving jobs with `externalId = "<boardName>:<job.id>"`, `jobUrl`→`applyUrl` fallback as `employer_ats`, and `descriptionPlain`→`descriptionHtml` fallback. Verify: apps/worker/src/ingestion/sources/ashby-feed.test.ts "ingests listed Ashby jobs across boards with pre-filtering, URL and description fallbacks"
- [ ] AC-2 [behavior] `readAshbyPage` isolates per-board errors (`404`, `5xx`, timeout, `body_limit`, invalid JSON) via `skippedBoardError` while advancing to the next board, aborts on fatal/control errors, and isolates malformed individual job items without losing valid sibling jobs. Verify: apps/worker/src/ingestion/sources/ashby-feed.test.ts "isolates failing Ashby boards and malformed job records while aborting on fatal errors"
- [ ] AC-3 [behavior] `production-pipeline.ts` delegates `isAllowedTarget` and `workerConfig.prefilter` inheritance through `SOURCE_STRATEGIES`, allowing only exact configured `https://api.ashbyhq.com/posting-api/job-board/<boardName>` URLs (no query string) and merging global `prefilter` keywords into Ashby filters while preserving existing source behavior. Verify: apps/worker/src/production-pipeline.test.ts "enforces Ashby SSRF allowlist and merges workerConfig.prefilter via SourceStrategy registry"
- [ ] AC-4 [behavior] Cross-source deduplication prefers an Ashby `employer_ats` record with a description over a duplicate aggregator record and preserves `alsoSeenOn` provenance. Verify: apps/worker/src/screening/deduplication.test.ts "prefers Ashby employer_ats record with description over aggregator duplicate and preserves alsoSeenOn"

## Test Requirement

Independent test scope covers multi-board Ashby ingestion, `isListed: false` exclusion, `department`/`team`/`secondaryLocations`/`title` filtering with fail-open behavior, `jobUrl`→`applyUrl` and `descriptionPlain`→`descriptionHtml` fallbacks, per-board and per-item fault isolation, SSRF allow/deny matrix and `workerConfig.prefilter` inheritance through `SourceStrategy`, and cross-source deduplication. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] Existing `jobicy`, `himalayas`, and `greenhouse` feed and production pipeline tests continue to pass without behavior regressions after migrating to `SOURCE_STRATEGIES` and shared `keyword-match.ts`. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "preserves existing Greenhouse ingestion behavior through SourceStrategy registry"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Ashby Source Slice 1 (`docs/ashby-source-slice1-issue-draft.md`) must be merged first.
