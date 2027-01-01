# Technical plan: Centralized Cross-Source Prefilter & Diagnostic Title Corpus

- **Approved PRD:** [docs/centralized-prefilter-prd.md](centralized-prefilter-prd.md) (Approved owner, 2027-01-01)
- **Status:** Approved (owner, 2027-01-01)
- **Date:** 2027-01-01

## Existing architecture and affected modules

- `packages/core/src/worker-config.ts`: owns `workerPrefilterSchema` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`).
- `packages/core/src/ingestion/source-settings.ts`: owns `greenhouseFiltersSchema`, `ashbyFiltersSchema`, `himalayasFiltersSchema`, `jobicyFiltersSchema`.
- `apps/worker/src/ingestion/sources/keyword-match.ts`: owns `normalizeForTokenMatch`, `normalizeKeywords`, `hasTokenMatch`.
- `apps/worker/src/ingestion/sources/greenhouse-filter.ts` & `ashby-filter.ts`: currently duplicate token matching and filter evaluation for Greenhouse and Ashby.
- `apps/worker/src/ingestion/sources/himalayas.ts`, `himalayas-wire.ts`, `jobicy.ts`, `jobicy-wire.ts`: currently decode and normalize every wire item without prefiltering.
- `apps/worker/src/ingestion/sources/registry.ts`: owns `SOURCE_STRATEGIES` and `applyPrefilterForEffectiveSource`, currently implemented only for `greenhouse` and `ashby`.
- `apps/worker/src/screening/prefilter.ts`: duplicates `keyword-match.ts` helpers and evaluates `IngestedVacancy` candidates before `runDirectRanking`.
- `apps/worker/src/production-pipeline.ts`: calls `applyPrefilterForEffectiveSource` during `resolvePermittedSources` and `prefilterCandidates` before `runDirectRanking`.

No new packages, Firestore collections, composite indexes, or npm dependencies are needed. Architecture boundaries (`pnpm lint:architecture`) remain unchanged.

## Contracts, data and state

1. **Core Zod schema changes (`packages/core`):**
   - `workerPrefilterSchema`:
     - `titleIncludeKeywords`: `z.array(nonblankText(64)).max(128).optional()`
     - `titleExcludeKeywords`: `z.array(nonblankText(64)).max(300).optional()`
     - `locationIncludeKeywords`: `z.array(nonblankText(64)).max(64).optional()`
     - `seniorityExcludeKeywords`: `z.array(nonblankText(64)).max(64).optional()`
     - `departmentIncludeKeywords`: `z.array(nonblankText(64)).max(32).optional()`
     - `departmentExcludeKeywords`: `z.array(nonblankText(64)).max(32).optional()`
   - `greenhouseFiltersSchema` & `ashbyFiltersSchema`:
     - Raise `titleIncludeKeywords` to `max(128)` and `titleExcludeKeywords` to `max(300)`.
   - `himalayasFiltersSchema` & `jobicyFiltersSchema`:
     - Unchanged in Firestore/core schemas (remain strictly upstream API query params).

2. **Unified candidate filter (`apps/worker/src/ingestion/sources/candidate-filter.ts`):**
   - `CandidateFilterRules`: optional `departmentIncludeKeywords`, `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleIncludeKeywords`, `titleExcludeKeywords`, `seniorityExcludeKeywords`.
   - `CandidateFilterInput`: `{ title?: string | null; departments?: readonly string[]; locations?: readonly string[]; isWorldwide?: boolean; seniorities?: readonly string[] }`.
   - `CandidateFilterDiagnosis`:
     - `{ matched: true; matchedIncludeKeyword: string | null }`
     - `{ matched: false; reason: 'department_include' | 'department_exclude' | 'location_include' | 'seniority_exclude' | 'title_exclude' | 'title_include'; matchedKeyword: string | null }`
   - `compileCandidateFilter(rules)`, `diagnoseCandidateFilter(input, compiled)`, `matchesCandidateFilter(input, compiled)`.
   - Reuse `keyword-match.ts` (`normalizeForTokenMatch`, `normalizeKeywords`, `hasTokenMatch` + a helper returning the first matched keyword for diagnostics).
   - `greenhouse-filter.ts`, `ashby-filter.ts`, and `apps/worker/src/screening/prefilter.ts` become thin field-extraction wrappers delegating all matching to `candidate-filter.ts`.

3. **Runtime prefilter propagation across all 4 sources (`registry.ts` & `config.ts`):**
   - Add optional `prefilter?: WorkerPrefilter | undefined` to `ReadySourceSettings` (or attach via `applyPrefilterForEffectiveSource` so `readPageForEffectiveSource` passes `prefilter` to `readHimalayasPage` and `readJobicyPage` without altering Firestore schemas for `himalayas`/`jobicy`).
   - For `greenhouse` and `ashby`, `mergeBoardPrefilter` in `registry.ts` also merges `departmentIncludeKeywords` and `departmentExcludeKeywords` from `workerConfig.prefilter` (deduplicated union).
   - For `himalayas` (`readHimalayasPage` / `decodeHimalayasPage`) and `jobicy` (`readJobicyPage` / `decodeJobicyPage`):
     - Validate raw envelope, `over_delivery` (`rawCount > maxItems`), Jobicy `jobCount === rawCount`, and compute `next` cursor from the **raw** response first.
     - Extract raw `{ title, locations, isWorldwide, seniorities }` per wire item and filter via `matchesCandidateFilter` before calling `normalizeHimalayasVacancy` / `normalizeJobicyVacancy`.
     - Return `returnedCount = keptJobs.length` so `maxRecords` budget and Firestore persistence count only surviving items, while `next` cursor still advances across pages even if a page filters down to `0` kept items.

4. **Diagnostic title-corpus fixture & test (`apps/worker/src/screening/`):**
   - `title-filter-corpus.fixture.json`: anonymized `{ keep: string[], drop: string[] }` (`411` keep, `817` drop — titles only, zero company names or metadata).
   - `title-filter-reference-rules.ts` (or colocated test config): the owner-approved reference `titleIncludeKeywords` and `titleExcludeKeywords` matching the `1,228`-title corpus.
   - `formatCorpusDiagnosticReport(results)` + `title-filter-corpus.test.ts`: evaluates all `1,228` titles with `diagnoseCandidateFilter`, asserts `falseNegatives.length === 0` and `falsePositives.length === 0`, and on any mismatch throws a structured report listing every FN/FP title with its exact matched rule and top offending keywords.

## Reliability, security and resource use

- **Security:** No regexes (zero ReDoS), no new network endpoints, SSRF allowlists unchanged, zero company names or personal data in Git fixtures.
- **Reliability:** `over_delivery`, `jobCount`, and pagination cursor integrity are preserved on `himalayas` and `jobicy` by validating raw responses before filtering. Fail-open behavior on missing `location`, `department`, or `seniority` is preserved uniformly across all 4 sources and pre-ranking.
- **Resource bounds:** Linear in-memory token scan (`< 20 ms` for `2,800` candidates). Eliminates Firestore writes and future Jobicy status-check requests for prefiltered items.

## Implementation phases

### Phase 1: Single vertical slice — Core contracts, unified cross-source filter, early filtering for all 4 sources, and diagnostic corpus suite

Because all pieces share the same small contract (`WorkerPrefilter` → `candidate-filter.ts` → 4 strategies + `prefilter.ts` + corpus test), delivering this as **one cohesive Issue** avoids intermediate half-wired states and ceremony.

- **Goal and affects:**
  - `packages/core/src/worker-config.ts`, `packages/core/src/worker-config.test.ts`
  - `packages/core/src/ingestion/source-settings.ts`, `packages/core/src/ingestion/source-settings.test.ts`
  - `apps/worker/src/ingestion/config.ts`
  - `apps/worker/src/ingestion/sources/keyword-match.ts`
  - `apps/worker/src/ingestion/sources/candidate-filter.ts` (new)
  - `apps/worker/src/ingestion/sources/greenhouse-filter.ts`, `ashby-filter.ts`
  - `apps/worker/src/ingestion/sources/himalayas.ts`, `himalayas-wire.ts`, `himalayas-feed.test.ts`
  - `apps/worker/src/ingestion/sources/jobicy.ts`, `jobicy-wire.ts`, `jobicy-feed.test.ts`
  - `apps/worker/src/ingestion/sources/registry.ts`
  - `apps/worker/src/screening/prefilter.ts`, `prefilter.test.ts`
  - `apps/worker/src/screening/title-filter-corpus.fixture.json` (new)
  - `apps/worker/src/screening/title-filter-corpus.test.ts` (new)
  - `apps/worker/src/production-pipeline.test.ts`
- **Dependencies:** Approved PRD and Technical Plan.
- **Tasks:**
  1. Extend `packages/core` Zod schemas (`workerPrefilterSchema`, `greenhouseFiltersSchema`, `ashbyFiltersSchema`).
  2. Add `findTokenMatch` to `keyword-match.ts` and implement `candidate-filter.ts` (`compileCandidateFilter`, `diagnoseCandidateFilter`, `matchesCandidateFilter`).
  3. Refactor `greenhouse-filter.ts`, `ashby-filter.ts`, and `screening/prefilter.ts` to delegate to `candidate-filter.ts` (adding `seniorityExcludeKeywords` support in `prefilter.ts`).
  4. Wire centralized `prefilter` propagation in `registry.ts` for all 4 sources (`greenhouse`, `ashby`, `himalayas`, `jobicy`), and apply early filtering in `himalayas-wire.ts` / `jobicy-wire.ts` after raw envelope/`over_delivery`/pagination validation.
  5. Add anonymized `title-filter-corpus.fixture.json` and `title-filter-corpus.test.ts` with structured FN/FP rule-attribution diagnostics.
- **Tests and documentation:** All unit tests in `packages/core` and `apps/worker`, `pnpm check`, `pnpm build`, and `docs/roadmap.md` update upon merge.
- **Done when:** AC-1 through AC-5 pass deterministically offline and CI (`pnpm check`, `pnpm build`) succeeds.

## Traceability and unresolved decisions

| PRD Criterion | Phase & Modules                                                                           | Evidence                                                                           |
| ------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| AC-1          | Phase 1: `packages/core` (`worker-config.ts`, `source-settings.ts`)                       | Unit tests in `worker-config.test.ts`, `source-settings.test.ts`                   |
| AC-2          | Phase 1: `candidate-filter.ts`, `greenhouse-filter.ts`, `ashby-filter.ts`, `prefilter.ts` | Unit tests in `prefilter.test.ts`, `greenhouse-feed.test.ts`, `ashby-feed.test.ts` |
| AC-3          | Phase 1: `himalayas-wire.ts`, `himalayas.ts`, `jobicy-wire.ts`, `jobicy.ts`               | Unit tests in `himalayas-feed.test.ts`, `jobicy-feed.test.ts`                      |
| AC-4          | Phase 1: `registry.ts`, `production-pipeline.ts`                                          | Unit tests in `production-pipeline.test.ts`                                        |
| AC-5          | Phase 1: `title-filter-corpus.fixture.json`, `title-filter-corpus.test.ts`                | Diagnostic Vitest corpus test (`411 keep` / `817 drop`)                            |

### Complexity justification (KISS and YAGNI)

- **Rejected:** Adding duplicate keyword arrays into `himalayasFiltersSchema` and `jobicyFiltersSchema` in Firestore — unnecessary schema duplication; passing `workerConfig.prefilter` at runtime via `registry.ts` keeps Firestore config single-sourced.
- **Rejected:** Splitting into 2 separate PRs (core schema vs worker wiring) — all files form one small, tightly coupled slice; a single PR keeps tests and implementation aligned.
- **Retained:** Keeping `screening/prefilter.ts` as an in-memory pre-ranking safety net alongside ingestion-time filtering — trivial cost (`< 10 ms`) and prevents stale 7-day-TTL Firestore records from burning Gemini quota after rule updates.
- **Unresolved decisions:** None.
