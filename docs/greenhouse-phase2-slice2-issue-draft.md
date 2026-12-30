# Greenhouse Phase 2 Slice 2: Dedicated two-step Greenhouse strategy, in-board filter, and docs sync

## Context

Problem: Fetching monolithic `GET /v1/boards/<token>/jobs?content=true` payloads drops large Greenhouse boards (> 4 MiB, such as 245–720 job enterprise boards) and downloads full HTML for thousands of out-of-scope jobs before filtering.

Why it matters: Switching Greenhouse to its own dedicated two-step strategy (`GET /v1/boards/<token>/jobs` lightweight index → `greenhouse-filter.ts` → `GET /v1/boards/<token>/jobs/<jobId>` only for surviving candidates) unlocks oversized boards within 4 MiB and 512Mi RAM while cutting bandwidth by ~80–90% without touching `jobicy` or `himalayas`.

After the task: Greenhouse runs its own isolated two-step strategy in `apps/worker/src/ingestion/sources/greenhouse*.ts` with in-board department/location/title filtering, per-job fault isolation, bounded detail fetches, SSRF detail-path allowlisting, and synchronized documentation.

Boundary: Covers `apps/worker/src/ingestion/sources/greenhouse-filter.ts`, `greenhouse-wire.ts`, `greenhouse.ts`, `apps/worker/src/ingestion/config.ts`, `run-feed.ts`, `apps/worker/src/production-pipeline.ts`, their unit tests, and `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`. Does not modify `jobicy.ts`, `himalayas.ts`, `apps/web`, `packages/agent`, `packages/firestore`, or Terraform.

Prohibitions: Do not bypass `createHttpAttempt` SSRF/TLS/DNS/redirect guards for detail fetches, create per-job Firestore attempt journals, add dependencies, or commit real company lists or personal data to Git.

Public contract: Follows [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Approved 2026-12-30) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Approved 2026-12-30), Phase 2.

## Affects

- `apps/worker/src/ingestion/sources/greenhouse-filter.ts`
- `apps/worker/src/ingestion/sources/greenhouse-wire.ts`
- `apps/worker/src/ingestion/sources/greenhouse.ts`
- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- `apps/worker/src/ingestion/config.ts`
- `apps/worker/src/ingestion/run-feed.ts`
- `apps/worker/src/production-pipeline.ts`
- `apps/worker/src/production-pipeline.test.ts`
- `docs/architecture.md`
- `docs/local-development.md`
- `docs/roadmap.md`

## Docs to Read

- `docs/greenhouse-phase2-prefilter-prd.md`, `FR-2`, `FR-3`, `AC-2`, `AC-3`, `AC-4`, and `AC-6`.
- `docs/greenhouse-phase2-prefilter-technical-plan.md`, Phase 2 two-step strategy and SSRF allowlist.
- `docs/engineering-standards.md`, readability and minimal diffs.

## Key Invariants

- INV-1 Detail fetches execute exclusively through SSRF-guarded `isAllowedTarget` allowing only `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs/<numericId>` with redirects disabled.
- INV-2 Missing/empty `departments` or `location` on lightweight index entries pass inclusion filters (fail-open).
- INV-3 A failing detail fetch (`404`/`5xx`/timeout/invalid JSON) on one job never aborts other surviving jobs or boards.

## Acceptance Criteria

- [ ] AC-1 [behavior] `greenhouse-filter.ts` filters lightweight board entries by `departmentIncludeKeywords` (fail-open on empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on empty, supports multi-location strings), and `titleExcludeKeywords` with token-boundary safety. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "filters lightweight Greenhouse board entries by department, location, and title before detail fetch"
- [ ] AC-2 [behavior] Greenhouse two-step adapter fetches `/v1/boards/<token>/jobs` (without `?content=true`), fetches `/v1/boards/<token>/jobs/<id>` only for surviving items up to `maxDetailFetches`, isolates single-job `404`/`5xx` failures, and normalizes descriptions. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "fetches Greenhouse job details only for filtered candidates and isolates single-job failures"
- [ ] AC-3 [behavior] `production-pipeline.ts` `isAllowedTarget` allows `/v1/boards/<configuredToken>/jobs` and `/v1/boards/<configuredToken>/jobs/<numericId>` and rejects unconfigured tokens, non-numeric IDs, path traversal, other hosts, and redirects. Verify: apps/worker/src/production-pipeline.test.ts "allows configured Greenhouse job detail URLs and rejects invalid detail paths"
- [ ] AC-4 [doc] Architecture, local development, and roadmap documentation reflect Greenhouse Phase 2 two-step strategy and cross-source prefilter with synthetic examples only. Verify: docs/architecture.md

## Test Requirement

Independent test scope covers `greenhouse-filter.ts` edge cases, two-step index-to-detail flow with per-job fault isolation and detail-fetch budget cap, and SSRF `isAllowedTarget` detail URL boundaries using 100% synthetic `.example` fixtures. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] Inline `content` on a Greenhouse item normalizes without redundant detail fetches when already present, and detail budget cap stops detail fetches cleanly without failing the board. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "respects maxDetailFetches budget cap cleanly across boards"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Greenhouse Phase 2 Slice 1 (`greenhouse-phase2-slice1-issue-draft.md`) must be merged first.
