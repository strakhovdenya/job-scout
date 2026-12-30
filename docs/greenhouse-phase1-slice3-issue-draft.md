# Greenhouse Phase 1 Slice 3: employer ATS deduplication preference and documentation sync

## Context

Problem: When the same vacancy is ingested from both Greenhouse (direct `employer_ats` link) and an aggregator (`jobicy` or `himalayas`), `deduplicateByVacancy` currently ranks candidates only by structured location tier and description length, which can discard the direct employer application link in favor of an aggregator link.

Why it matters: Direct employer ATS links give the candidate the canonical application route and higher reliability while `alsoSeenOn` preserves cross-source provenance.

After the task: `deduplicateByVacancy` prefers `destination.kind === 'employer_ats'` over `'aggregator'` when a valid description is present, preserves `alsoSeenOn`, and repository docs reflect Greenhouse Phase 1.

Boundary: Covers `apps/worker/src/screening/deduplication.ts`, its unit tests, and architecture/local-development/roadmap docs. Does not alter Firestore schemas, ranking prompts, or Terraform.

Prohibitions: Do not remove `alsoSeenOn` provenance, merge away same-source records, add dependencies, or commit real company board lists or personal data to documentation.

Public contract: Follows [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved 2026-12-30) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved 2026-12-30): `deduplicateByVacancy` keeps its existing signature and return shape while preferring `employer_ats` over `aggregator` at comparable quality.

## Affects

- `apps/worker/src/screening/deduplication.ts`
- `apps/worker/src/screening/deduplication.test.ts`
- `docs/architecture.md`
- `docs/local-development.md`
- `docs/roadmap.md`

## Docs to Read

- `docs/greenhouse-source-prd.md`, `AC-7` and `AC-8`.
- `docs/greenhouse-source-technical-plan.md`, Phase 3 deduplication scoring rule and doc updates.
- `docs/engineering-standards.md`, readability and minimal diffs.

## Key Invariants

- INV-1 Cross-source deduplication preserves losing source keys in `alsoSeenOn`.
- INV-2 A missing-description `employer_ats` record never overrides a full-description record.
- INV-3 Zero real company board lists, vacancy payloads, or personal data appear in Git.

## Acceptance Criteria

- [ ] AC-1 [behavior] `deduplicateByVacancy` selects a Greenhouse `employer_ats` record over a matching Himalayas or Jobicy `aggregator` repost when descriptions are present and records the losing source in `alsoSeenOn`. Verify: apps/worker/src/screening/deduplication.test.ts "prefers employer_ats Greenhouse record over aggregator repost and preserves alsoSeenOn"
- [ ] AC-2 [doc] Architecture, local development, and roadmap documentation reflect Greenhouse Phase 1 without real company lists or secrets. Verify: docs/architecture.md

## Test Requirement

Independent test scope covers cross-source deduplication between `greenhouse` and `himalayas`/`jobicy` in both input orders, including a missing-description edge case. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] Missing-description `employer_ats` record does not override a full-description aggregator record. Verify: apps/worker/src/screening/deduplication.test.ts "does not let missing-description employer_ats override full-description aggregator record"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Greenhouse Phase 1 Slice 2 (`greenhouse-phase1-slice2-issue-draft.md`) must be merged first.

## Manual verification (owner, not gated)

After merging Slice 3 and deploying `job-scout-worker`, owner updates Firestore `workerConfig/active` with their curated `greenhouse.settings.filters.boards` list (outside Git), triggers one bounded live worker run, and checks `workerRuns/<runId>` counts and any `404`/empty boards to prune migrated tokens.
