# Greenhouse Phase 1 Slice 2: offline Greenhouse adapter, fault isolation, and production pipeline wiring

## Context

Problem: After Slice 1 establishes `greenhouse` contracts, the worker still has no Greenhouse wire decoder, item normalizer, multi-board feed adapter, per-board fault isolation, or production pipeline SSRF allowlist.

Why it matters: Curated Greenhouse ingestion across ~70+ company boards requires deterministic HTML-escaped content normalization, optional conservative department filtering to protect Gemini Free Tier quota, strict SSRF boundaries, and per-board fault isolation so one migrated (`404`) board never aborts healthy boards.

After the task: `apps/worker` can ingest multiple configured Greenhouse boards sequentially through `runFixtureFeed` and `executeProductionPipeline`, isolating per-board failures while failing visibly if zero boards succeed.

Boundary: Covers `apps/worker` Greenhouse ingestion modules, synthetic offline fixtures, `run-feed.ts` board-isolation handling, and `production-pipeline.ts` wiring. Cross-source deduplication preference and docs sync belong to Slice 3.

Prohibitions: Do not add runtime dependencies, follow HTTP redirects, allow unconfigured board tokens or hosts outside `boards-api.greenhouse.io`, guess unknown language/eligibility, or commit real company lists, real vacancy payloads, or personal data.

Public contract: Follows [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved 2026-12-30) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved 2026-12-30): `greenhouseFeedRequest`, `decodeGreenhousePage`, `normalizeGreenhouseVacancy`, `readGreenhousePage`, `greenhouseFeedAdapter`, and `executeProductionPipeline` `isAllowedTarget` for `greenhouse`.

## Affects

- `apps/worker/src/ingestion/sources/greenhouse-wire.ts`
- `apps/worker/src/ingestion/sources/greenhouse-vacancy.ts`
- `apps/worker/src/ingestion/sources/greenhouse.ts`
- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- `apps/worker/src/ingestion/test-fixtures/greenhouse-feed/`
- `apps/worker/src/ingestion/config.ts`
- `apps/worker/src/ingestion/run-feed.ts`
- `apps/worker/src/production-pipeline.ts`
- `apps/worker/src/production-pipeline.test.ts`

## Docs to Read

- `docs/greenhouse-source-prd.md`, `AC-2` through `AC-6` and failure scenarios.
- `docs/greenhouse-source-technical-plan.md`, Phase 2 design, per-board fault isolation, and SSRF guard.
- `docs/engineering-standards.md`, error handling, readability, and offline test determinism.

## Key Invariants

- INV-1 Every Greenhouse request targets `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs?content=true` with zero redirects.
- INV-2 Greenhouse `language` maps to `postingLanguage`; `requiredLanguages` and `contractualEligibility` stay `{ kind: 'unknown' }`.
- INV-3 `absolute_url` maps to `application.destination = { kind: 'employer_ats', url }`; `applicationEmail` and `generalContactEmail` stay `null`.
- INV-4 When `departmentIncludeKeywords` is non-empty, jobs with missing or empty `departments` are retained (fail-open).
- INV-5 A `404`, `5xx`, timeout, body-limit, or invalid-JSON error on one board does not abort subsequent boards; the source fails only when zero boards succeed or a fatal/security/cancel stop occurs.

## Acceptance Criteria

- [ ] AC-1 [behavior] `decodeGreenhousePage` parses valid Greenhouse v1 JSON, decodes HTML-escaped descriptions via `normalizeDescription`, and isolates invalid individual job items without failing valid jobs on the same board. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "decodes HTML-escaped descriptions and quarantines malformed job items"
- [ ] AC-2 [behavior] `normalizeGreenhouseVacancy` sets `externalId` to `boardToken:jobId`, maps `absolute_url` to `employer_ats`, maps `language` to `postingLanguage` with unknown `requiredLanguages`, preserves `location.name` verbatim, and keeps emails `null`. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "normalizes Greenhouse job fields without fabricating eligibility or contacts"
- [ ] AC-3 [behavior] Optional `departmentIncludeKeywords` filters out non-matching departments while keeping matching departments and jobs with empty or missing `departments`. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "applies optional conservative department filter while keeping empty departments"
- [ ] AC-4 [behavior] Multi-board ingestion iterates configured boards sequentially, continues past a `404` or `5xx` board without dropping healthy boards, respects `maxRecords`, and fails the source when zero boards succeed. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "isolates single-board 404/5xx failures and fails source when zero boards succeed"
- [ ] AC-5 [behavior] `executeProductionPipeline` allows only configured Greenhouse board endpoints on `boards-api.greenhouse.io` and rejects unconfigured tokens, other hosts, and redirects. Verify: apps/worker/src/production-pipeline.test.ts "enforces Greenhouse SSRF allowlist and ingests enabled Greenhouse boards offline"

## Test Requirement

Independent test scope covers Greenhouse wire decoding, normalization, department filtering, multi-board pagination, per-board fault isolation, zero-healthy-boards failure, and production pipeline SSRF boundaries using synthetic `.example` fixtures and injected fake transport/clocks. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] Empty valid board (`{ "jobs": [] }`) counts as a successful board and advances to the next configured board. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "treats empty valid board as healthy and advances to next board"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Greenhouse Phase 1 Slice 1 (`greenhouse-phase1-slice1-issue-draft.md`) must be merged first.

## Manual verification (owner, not gated)

No owner-run live checks required before Slice 3; live dry-run happens after Phase 1 completes.
