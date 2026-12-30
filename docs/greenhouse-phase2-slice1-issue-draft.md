# Greenhouse Phase 2 Slice 1: Core filter contracts and cross-source pre-ranking filter

## Context

Problem: Out-of-scope roles across all sources (`jobicy`, `himalayas`, `greenhouse`)—such as `Lead RF Test & Integration Engineer`, `Data Scientist, Enterprise Analytics`, `Principal ...`, and `Architect ...`—currently reach Gemini direct ranking and waste daily Free Tier quota only to return `skip`.

Why it matters: Filtering clearly out-of-scope titles and non-target locations in-memory before `runDirectRanking` saves Gemini daily RPD, keeps the Inbox focused, and lets the owner tune keyword lists in Firestore `workerConfig/active` without code deploys.

After the task: `packages/core` validates optional `prefilter` settings, `prefilteredCount` (default `0`), and extended Greenhouse filter/budget fields with full backward compatibility; `apps/worker/src/screening/prefilter.ts` filters deduplicated candidates across all sources using token-boundary-safe matching before Gemini ranking and records `prefilteredCount` in `workerRuns`.

Boundary: Covers `packages/core/src/worker-config.ts`, `packages/core/src/ingestion/source-settings.ts`, `apps/worker/src/screening/prefilter.ts`, `apps/worker/src/production-pipeline.ts`, and their unit tests. Does not alter Greenhouse two-step detail fetching (Slice 2), `apps/web`, `packages/agent`, `packages/firestore`, or Terraform.

Prohibitions: Do not accept user-supplied regexes (ReDoS risk), drop vacancies with unknown/missing location, store excluded items in `screeningDirectRanks`, add dependencies, or commit real company lists or personal data to Git.

Public contract: Follows [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Approved 2026-12-30) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Approved 2026-12-30), Phase 1: `prefilterCandidates` returns `{ items, prefilteredCount }` with token-boundary-safe normalized matching and fail-open unknown location handling.

## Affects

- `packages/core/src/worker-config.ts`
- `packages/core/src/worker-config.test.ts`
- `packages/core/src/ingestion/source-settings.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `apps/worker/src/screening/prefilter.ts`
- `apps/worker/src/screening/prefilter.test.ts`
- `apps/worker/src/production-pipeline.ts`
- `apps/worker/src/production-pipeline.test.ts`

## Docs to Read

- `docs/greenhouse-phase2-prefilter-prd.md`, `FR-1`, `FR-4`, `AC-1`, and `AC-5`.
- `docs/greenhouse-phase2-prefilter-technical-plan.md`, Phase 1 contracts and token-boundary matching rules.
- `docs/engineering-standards.md`, readability and minimal diffs.

## Key Invariants

- INV-1 Existing `workerConfig/active` documents without `prefilter` or new Greenhouse filter fields, and existing `workerRuns` documents without `prefilteredCount`, remain valid without migration.
- INV-2 Token-boundary normalized matching prevents false positives on short tokens (`rf` matches `Lead RF Test & Integration Engineer` but never `Performance Engineer`; `vp` never matches `DevOps`).
- INV-3 Missing or unknown vacancy location is always preserved (fail-open) under `locationIncludeKeywords`.

## Acceptance Criteria

- [ ] AC-1 [behavior] `workerJobConfigSchema`, `greenhouseFiltersSchema`, `greenhouseBudgetsSchema`, and `workerRunSummarySchema` validate optional `prefilter`, extended Greenhouse filter/budget fields, and `prefilteredCount` (default `0`) while rejecting invalid keyword arrays and preserving backward compatibility. Verify: packages/core/src/worker-config.test.ts "validates optional prefilter and defaults prefilteredCount to 0"
- [ ] AC-2 [behavior] `prefilterCandidates` excludes matching titles (including `Lead RF Test & Integration Engineer`, `Data Scientist, Enterprise Analytics`, `Principal`, `Architect`) across `jobicy`, `himalayas`, and `greenhouse` without false positives on substrings (`Performance Engineer`, `DevOps`) and preserves fail-open behavior on unknown locations. Verify: apps/worker/src/screening/prefilter.test.ts "excludes matching titles across all sources with token-boundary safety and fail-open locations"
- [ ] AC-3 [behavior] `executeProductionPipeline` applies `workerConfig.prefilter` after deduplication and before `runDirectRanking`, spending zero AI calls on excluded candidates and recording exact `prefilteredCount` in `workerRuns`. Verify: apps/worker/src/production-pipeline.test.ts "prefilters out-of-scope candidates before direct ranking and records prefilteredCount"

## Test Requirement

Independent test scope covers core schema validation and backward compatibility, pure unit tests for `prefilterCandidates` (all 3 sources, short-token boundary safety, multi-location and fail-open unknown location), and offline pipeline integration confirming `prefilteredCount` and zero AI calls for excluded items. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] `greenhouseFiltersSchema` and `greenhouseBudgetsSchema` accept optional `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleExcludeKeywords`, and `maxDetailFetches` within bounds and reject out-of-bounds values. Verify: packages/core/src/ingestion/source-settings.test.ts "validates optional Greenhouse Phase 2 filter and detail budget fields"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Greenhouse Phase 1 (PRs #84–#87) and production fixes (PRs #88–#90) are merged on `main`.
