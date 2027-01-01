# Centralized cross-source prefilter and diagnostic title-corpus regression suite

## Context

Problem: `himalayas` and `jobicy` do not apply `workerConfig.prefilter` at ingestion time (persisting non-target vacancies to Firestore before pre-ranking), filter logic is duplicated across three modules, `titleExcludeKeywords` is capped at `100` (too small for phrase-based exclusions), `seniority` metadata is ignored by filtering, and there is no regression suite diagnosing rule changes against the owner-approved anonymized title corpus.

Why it matters: Non-target technical roles (`FinOps Engineer`, `Multigres Engineer`, `Forward Deployed Engineer`, `Platform Engineer`, `Design Engineer`, `Performance Engineer`, `Lead`/`Principal` roles) waste Firestore writes, capacity slots, Jobicy status checks, and Gemini screening quota.

After the task: One centralized candidate filter evaluates `workerConfig.prefilter` at the earliest safe stage across all four sources (`jobicy`, `himalayas`, `greenhouse`, `ashby`) and in pre-ranking, schema caps support phrase-based rules (`128` include / `300` exclude) plus optional `seniorityExcludeKeywords` and global department filters, and a Vitest corpus test verifies `411 keep` / `817 drop` anonymized titles with structured FN/FP rule-attribution diagnostics on failure.

Boundary: Covers `packages/core` schema contracts and `apps/worker` ingestion/screening filtering and tests. Does not modify live production Firestore `workerConfig/active`, `apps/web`, `packages/agent`, `packages/firestore`, or `infra/terraform`.

Prohibitions: Do not add runtime npm dependencies, accept regex filters from config, commit company names/URLs/descriptions/raw payloads to Git fixtures, or break `over_delivery` / pagination cursor invariants on `himalayas` and `jobicy`.

Public contract: `workerPrefilterSchema` (`titleIncludeKeywords <= 128`, `titleExcludeKeywords <= 300`, optional `seniorityExcludeKeywords`, `departmentIncludeKeywords`, `departmentExcludeKeywords`); `compileCandidateFilter` / `diagnoseCandidateFilter` / `matchesCandidateFilter` in `apps/worker/src/ingestion/sources/candidate-filter.ts`; `applyPrefilterForEffectiveSource` applying centralized prefiltering across all four sources in `registry.ts`.

## Affects

- `packages/core/src/worker-config.ts`
- `packages/core/src/worker-config.test.ts`
- `packages/core/src/ingestion/source-settings.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `apps/worker/src/ingestion/config.ts`
- `apps/worker/src/ingestion/sources/keyword-match.ts`
- `apps/worker/src/ingestion/sources/candidate-filter.ts`
- `apps/worker/src/ingestion/sources/greenhouse-filter.ts`
- `apps/worker/src/ingestion/sources/ashby-filter.ts`
- `apps/worker/src/ingestion/sources/himalayas-wire.ts`
- `apps/worker/src/ingestion/sources/himalayas.ts`
- `apps/worker/src/ingestion/sources/himalayas-feed.test.ts`
- `apps/worker/src/ingestion/sources/jobicy-wire.ts`
- `apps/worker/src/ingestion/sources/jobicy.ts`
- `apps/worker/src/ingestion/sources/jobicy-feed.test.ts`
- `apps/worker/src/ingestion/sources/registry.ts`
- `apps/worker/src/screening/prefilter.ts`
- `apps/worker/src/screening/prefilter.test.ts`
- `apps/worker/src/screening/title-filter-corpus.fixture.json`
- `apps/worker/src/screening/title-filter-corpus.test.ts`
- `apps/worker/src/production-pipeline.test.ts`
- `docs/roadmap.md`

## Docs to Read

- `docs/centralized-prefilter-prd.md`, approved product requirements and invariants.
- `docs/centralized-prefilter-technical-plan.md`, architecture, contracts, and phase design.
- `docs/engineering-standards.md`, craftsmanship and complexity justification rules.

## Key Invariants

- INV-1 Missing or blank `department`, `location`, or `seniority` metadata is always fail-open.
- INV-2 `himalayas` and `jobicy` validate `over_delivery`, `jobCount`, and `next` pagination/cursor against raw provider counts before prefiltering.
- INV-3 Existing `workerConfig/active` documents omitting new optional prefilter fields remain 100% backward-compatible.
- INV-4 `title-filter-corpus.fixture.json` contains only anonymized job title strings (`keep` and `drop`), with zero company names, URLs, descriptions, or personal data.

## Acceptance Criteria

- [ ] AC-1 [behavior] `workerPrefilterSchema`, `greenhouseFiltersSchema`, and `ashbyFiltersSchema` accept up to `128` `titleIncludeKeywords` and `300` `titleExcludeKeywords`, validate optional `seniorityExcludeKeywords`, `departmentIncludeKeywords`, and `departmentExcludeKeywords` on `workerPrefilterSchema`, stay backward-compatible when omitted, and reject blank or oversized arrays. Verify: packages/core/src/worker-config.test.ts "validates expanded centralized prefilter bounds and optional seniority and department fields"
- [ ] AC-2 [behavior] The unified candidate filter evaluates title, location (including worldwide and fail-open), department (fail-open), and seniority (fail-open) consistently and returns exact rule-attribution diagnostics. Verify: apps/worker/src/screening/prefilter.test.ts "evaluates centralized title, location, department, and seniority rules with fail-open semantics and diagnostics"
- [ ] AC-3 [behavior] `himalayas` and `jobicy` filter non-matching items at decode/read time before normalization and persistence while preserving raw `over_delivery` detection and advancing `next` pagination/cursor when a page filters down to zero surviving items. Verify: apps/worker/src/ingestion/sources/himalayas-feed.test.ts "applies centralized prefilter before normalization while preserving over_delivery and pagination"
- [ ] AC-4 [behavior] `applyPrefilterForEffectiveSource` propagates `workerConfig.prefilter` across all four sources (including global department filters into `greenhouse` and `ashby` and runtime prefilter into `himalayas` and `jobicy`). Verify: apps/worker/src/production-pipeline.test.ts "propagates centralized prefilter across all four sources before ingestion"
- [ ] AC-5 [behavior] The anonymized `1,228`-title corpus regression suite passes with zero false negatives (`411 keep`) and zero false positives (`817 drop`) against the approved reference rules, and emits a structured FN/FP rule-attribution analysis on rule regressions. Verify: apps/worker/src/screening/title-filter-corpus.test.ts "classifies all approved anonymized titles and produces structured diagnostics on regression"
- [ ] AC-6 [doc] Roadmap documents the centralized cross-source prefilter and diagnostic title-corpus suite. Verify: docs/roadmap.md

## Test Requirement

Independent test scope covers core schema validation (`packages/core`), unified filter semantics and diagnostics, early ingestion filtering + `over_delivery`/pagination invariants for `himalayas` and `jobicy`, cross-source prefilter propagation in `registry.ts` / `production-pipeline.ts`, and the anonymized `1,228`-title corpus regression suite with diagnostic failure formatting. Record the protected tests and their expected and observed results in the Test Engineer handoff.

- [ ] TR-1 [behavior] `jobicy` applies centralized prefilter before normalization while preserving `over_delivery`, `jobCount`, and `nextCursor` pagination invariants. Verify: apps/worker/src/ingestion/sources/jobicy-feed.test.ts "applies centralized prefilter before normalization while preserving over_delivery and cursor pagination"
- [ ] TR-2 [behavior] `greenhouseFiltersSchema` and `ashbyFiltersSchema` enforce the raised `128` include and `300` exclude keyword bounds. Verify: packages/core/src/ingestion/source-settings.test.ts "validates raised title keyword caps on greenhouse and ashby filters"

## Definition of Done

Record frozen baseline verification, the final PR and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Approved PRD (`docs/centralized-prefilter-prd.md`) and Technical Plan (`docs/centralized-prefilter-technical-plan.md`).

## Manual verification (owner, not gated)

- After deployment, update `workerConfig/active.prefilter` in production Firestore (`jobscout-production`) with the approved phrase-based rule set and remove duplicate per-source keyword lists from `greenhouse`/`ashby`.
