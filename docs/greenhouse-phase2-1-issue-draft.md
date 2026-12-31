# Greenhouse Phase 2.1: /departments index, titleIncludeKeywords, and unified prefilter inheritance

## Context

Problem: Live Greenhouse runs after Phase 2 still pass non-engineering roles (such as warehouse, payroll, marketing, and operations titles) through the index filter because `GET /v1/boards/<token>/jobs` without `?content=true` omits `departments`, leaving `departmentIncludeKeywords` and `departmentExcludeKeywords` silently skipped under fail-open behavior. In addition, blacklist-only `titleExcludeKeywords` cannot cover all non-target professions on company-wide ATS boards, and `workerConfig.prefilter` rules currently run only after Greenhouse detail fetches and Firestore writes.

Why it matters: Dropping non-target vacancies at the Greenhouse index stage saves HTTP detail-fetch budget (`maxDetailFetches`), Firestore writes, and Gemini Free Tier RPD without re-introducing oversized `?content=true` payloads.

After the task: Greenhouse Step 1 fetches lightweight `GET /v1/boards/<token>/departments` payloads with real department metadata, both Greenhouse and cross-source prefiltering support optional positive `titleIncludeKeywords`, and `production-pipeline.ts` merges `workerConfig.prefilter` into Greenhouse's effective index filters before detail fetches while tightening SSRF allowlisting to `/departments` and `/jobs/<numericId>`.

Boundary: Covers `packages/core/src/ingestion/source-settings.ts`, `packages/core/src/worker-config.ts`, `apps/worker/src/ingestion/sources/greenhouse-filter.ts`, `greenhouse-wire.ts`, `greenhouse.ts`, `apps/worker/src/screening/prefilter.ts`, `apps/worker/src/production-pipeline.ts`, their unit tests, and `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`. Does not modify `jobicy.ts`, `himalayas.ts`, `apps/web`, `packages/agent`, `packages/firestore`, or Terraform.

Prohibitions: Do not add npm dependencies, accept raw regex strings from Firestore config, bypass `createHttpAttempt` SSRF/TLS/DNS/redirect guards, revert to `?content=true` board listings, or commit real company board lists or personal data to Git.

Public contract: Follows [greenhouse-phase2-prefilter-prd.md](greenhouse-phase2-prefilter-prd.md) (Phase 2.1 Amendment) and [greenhouse-phase2-prefilter-technical-plan.md](greenhouse-phase2-prefilter-technical-plan.md) (Phase 2.1 Amendment). `greenhouseFiltersSchema` and `workerPrefilterSchema` gain optional `titleIncludeKeywords: z.array(nonblankText(64)).max(64).optional()`.

## Affects

- `packages/core/src/ingestion/source-settings.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `packages/core/src/worker-config.ts`
- `packages/core/src/worker-config.test.ts`
- `apps/worker/src/ingestion/sources/greenhouse-filter.ts`
- `apps/worker/src/ingestion/sources/greenhouse-wire.ts`
- `apps/worker/src/ingestion/sources/greenhouse.ts`
- `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`
- `apps/worker/src/ingestion/test-fixtures/greenhouse-feed/settings.ts`
- `apps/worker/src/screening/prefilter.ts`
- `apps/worker/src/screening/prefilter.test.ts`
- `apps/worker/src/production-pipeline.ts`
- `apps/worker/src/production-pipeline.test.ts`
- `docs/architecture.md`
- `docs/local-development.md`
- `docs/roadmap.md`

## Docs to Read

- `docs/greenhouse-phase2-prefilter-prd.md`, Phase 2.1 Amendment (`FR-5`, `FR-6`, `FR-7`, `AC-7` to `AC-10`).
- `docs/greenhouse-phase2-prefilter-technical-plan.md`, Phase 2.1 Amendment (decoding, matching, SSRF, prefilter merge).
- `docs/engineering-standards.md`, complexity justification, readability, and minimal diffs.

## Key Invariants

- INV-1 Missing or unassigned Greenhouse departments (`id: null`, blank name, or `"No Department"`) remain fail-open for `departmentIncludeKeywords`.
- INV-2 Existing `workerConfig/active` documents without `titleIncludeKeywords` parse cleanly with zero behavioral change.
- INV-3 Greenhouse requests remain pinned to `https://boards-api.greenhouse.io` with configured board tokens, allowing only `/v1/boards/<token>/departments` and `/v1/boards/<token>/jobs/<numericId>` with redirects disabled.
- INV-4 All keyword matching uses token-boundary-safe normalized string matching with zero user-supplied `RegExp`.

## Acceptance Criteria

- [ ] AC-1 [behavior] `greenhouseFiltersSchema` and `workerPrefilterSchema` accept optional bounded `titleIncludeKeywords`, remain backward-compatible when omitted, and reject invalid or oversized arrays. Verify: packages/core/src/worker-config.test.ts "validates optional titleIncludeKeywords in workerPrefilterSchema and rejects oversized arrays"
- [ ] AC-2 [behavior] Greenhouse Step 1 fetches `/v1/boards/<token>/departments`, deduplicates jobs appearing in multiple departments while merging real department names, treats `"No Department"` or `id: null` as fail-open for `departmentIncludeKeywords`, and filters by department, location, `titleIncludeKeywords`, and `titleExcludeKeywords` before detail fetches. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "decodes Greenhouse departments index, deduplicates multi-department jobs, and filters before detail fetch"
- [ ] AC-3 [behavior] `prefilterCandidates` enforces optional `titleIncludeKeywords` alongside `titleExcludeKeywords` and `locationIncludeKeywords` using token-boundary-safe matching across all sources. Verify: apps/worker/src/screening/prefilter.test.ts "filters candidates by titleIncludeKeywords alongside titleExcludeKeywords with token-boundary safety"
- [ ] AC-4 [behavior] `production-pipeline.ts` merges `workerConfig.prefilter` into Greenhouse effective index filters before ingestion and allows only `/v1/boards/<configuredToken>/departments` and `/v1/boards/<configuredToken>/jobs/<numericId>` in `isAllowedTarget`. Verify: apps/worker/src/production-pipeline.test.ts "merges workerConfig.prefilter into Greenhouse index filters and enforces departments and detail SSRF paths"
- [ ] AC-5 [doc] Architecture, local development, and roadmap documentation reflect Greenhouse `/departments` indexing, `titleIncludeKeywords`, and unified prefilter inheritance using synthetic examples only. Verify: docs/architecture.md

## Test Requirement

Independent test scope covers `packages/core` schema bounds for `titleIncludeKeywords`, Greenhouse `/departments` envelope decoding (including multi-department merging, `"No Department"` / `id: null` fail-open, and invalid envelopes), `greenhouse-filter.ts` and `prefilter.ts` `titleIncludeKeywords` token-boundary matching, and `production-pipeline.ts` prefilter inheritance and SSRF path allowlisting using 100% synthetic `.example` fixtures. Record protected tests and initial RED results in the Test Engineer handoff.

- [ ] TR-1 [behavior] `greenhouseFiltersSchema` accepts optional `titleIncludeKeywords` up to 64 non-blank entries and rejects blank or oversized arrays. Verify: packages/core/src/ingestion/source-settings.test.ts "validates optional titleIncludeKeywords in greenhouseFiltersSchema"
- [ ] TR-2 [behavior] Greenhouse rejects malformed `/departments` envelopes as `invalid_envelope` without aborting healthy boards. Verify: apps/worker/src/ingestion/sources/greenhouse-feed.test.ts "isolates malformed Greenhouse departments envelopes without aborting other boards"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Greenhouse Phase 2 Slices 1 and 2 (`greenhouse-phase2-slice1-issue-draft.md`, `greenhouse-phase2-slice2-issue-draft.md`) — Done and merged on `main`.
