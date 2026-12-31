# Ashby Source Slice 1: Core contracts and Firestore compatibility

## Context

Problem: JobScout's core ingestion schemas and Firestore ingestion repositories only recognize `jobicy`, `himalayas`, and `greenhouse`. Adding curated Ashby employer ATS boards (`api.ashbyhq.com`) requires validated core contracts and backward-compatible Firestore ingestion state before the worker strategy can be plugged in.

Why it matters: Establishing strict Zod boundaries (`ashbyBoardNameSchema`, `ashbyFiltersSchema`, `ashbyBudgetsSchema`, official Ashby policy hosts, `ashby_curated` retention) and backward-compatible `ingestionControl/worker` defaults lets existing production Firestore datasets adopt Ashby with zero migration and zero composite indexes.

After the task: `packages/core` accepts and validates `'ashby'` across `sourceKeySchema`, `sourcePolicySchema`, `sourceSettingsSchema`, `vacancyObservationSchema` (`<boardName>:<jobId>`), and `workerJobConfigSchema.sources.ashby`; `packages/firestore` registers `'ashby'` in `SOURCES` / `MAX_RECORDS`, rejects `phase: 'status'` for `'ashby'`, and defaults missing `retainedCounts.ashby` (`0`) and `deletionGaps.ashby` (`false`) on legacy `ingestionControl/worker` documents.

Boundary: Covers `packages/core` ingestion/worker-config contracts and `packages/firestore` ingestion repositories/documents plus their tests. Does not add the worker Ashby strategy or `SourceStrategy` registry (Slice 2), nor alter `apps/web`, `packages/agent`, Firestore composite indexes, or Terraform.

Prohibitions: Do not add npm dependencies, relax `sourcePolicySchema.ai` or `export` literals (`'blocked'`), accept path-traversal board names (`..`, `/`, `\`), break legacy `ingestionControl/worker` or `workerConfig/active` documents without `ashby`, or commit real company board lists or personal data to Git.

Public contract: Follows [ashby-source-prd.md](ashby-source-prd.md) (Approved 2026-12-31, Revision 1) and [ashby-source-technical-plan.md](ashby-source-technical-plan.md) (Approved 2026-12-31, Revision 1), Phase 1: `sourceKeySchema` includes `'ashby'`, `ashbyBudgetsSchema.maxFeedBodyBytes` allows up to 8 MiB (8,388,608 bytes), `sourcePolicySchema` enforces `'ashby_curated'` retention and official Ashby hosts, and `packages/firestore` preserves backward compatibility for existing control documents.

## Affects

- `packages/core/src/ingestion/attempt.ts`
- `packages/core/src/ingestion/observation.ts`
- `packages/core/src/ingestion/observation.test.ts`
- `packages/core/src/ingestion/run-contracts.ts`
- `packages/core/src/ingestion/source-settings.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `packages/core/src/worker-config.ts`
- `packages/core/src/worker-config.test.ts`
- `packages/core/src/index.ts`
- `packages/firestore/src/ingestion/documents.ts`
- `packages/firestore/src/ingestion/attempt-repository.ts`
- `packages/firestore/src/ingestion/fence.ts`
- `packages/firestore/src/ingestion/repository.integration.test.ts`

## Docs to Read

- `docs/ashby-source-prd.md`, `FR-01`, `FR-02`, `NFR-01`, `AC-01`, and `AC-02`.
- `docs/ashby-source-technical-plan.md`, Phase 1 contracts and Firestore compatibility rules.
- `docs/engineering-standards.md`, readability and minimal diffs.

## Key Invariants

- INV-1 Existing `workerConfig/active` documents without `sources.ashby` and existing `ingestionControl/worker` documents without `retainedCounts.ashby` or `deletionGaps.ashby` continue to parse and work without migration.
- INV-2 `ashbyBoardNameSchema` allows single-segment board names (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`) while rejecting `..` path traversal, path separators, query/fragment characters, and duplicate entries in `boards`.
- INV-3 `packages/firestore` rejects `phase: 'status'` attempts for `'ashby'` and adds zero Firestore composite indexes.

## Acceptance Criteria

- [ ] AC-1 [behavior] `sourceSettingsSchema`, `sourcePolicySchema`, and `ashbyBoardNameSchema`/`ashbyFiltersSchema`/`ashbyBudgetsSchema` accept valid `'ashby'` configs (including `maxFeedBodyBytes` up to 8 MiB and official Ashby references) and reject duplicate or path-traversal board names, non-official references, wrong retention values, and out-of-bounds budgets. Verify: packages/core/src/ingestion/source-settings.test.ts "validates Ashby source settings, policy, board names, and 8 MiB body budget"
- [ ] AC-2 [behavior] `workerJobConfigSchema` accepts `sources.ashby` (alone or alongside other sources) and `vacancyObservationSchema` validates `'ashby'` observations with `<boardName>:<jobId>` external IDs while preserving existing configs without `ashby`. Verify: packages/core/src/worker-config.test.ts "accepts ashby worker source configuration alone or alongside existing sources"
- [ ] AC-3 [behavior] `packages/firestore` registers `'ashby'` in ingestion control/source repositories, rejects `phase: 'status'` for `'ashby'`, and defaults missing `retainedCounts.ashby` (`0`) and `deletionGaps.ashby` (`false`) when reading pre-existing `ingestionControl/worker` documents. Verify: packages/firestore/src/ingestion/repository.integration.test.ts "supports ashby feed ingestion, rejects ashby status phase, and defaults missing legacy control fields"

## Test Requirement

Independent test scope covers core Zod schema validation for `'ashby'` settings, policy, observation identity, and worker config, plus Firestore ingestion tests verifying legacy `ingestionControl/worker` backward compatibility and `'ashby'` status-phase rejection. Record protected tests and initial failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] `vacancyObservationSchema` accepts `'ashby'` observations with `<boardName>:<jobId>` external IDs and rejects malformed `'ashby'` external IDs. Verify: packages/core/src/ingestion/observation.test.ts "validates ashby externalId format in vacancy observations"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

- Approved PRD ([ashby-source-prd.md](ashby-source-prd.md), Revision 1) and Technical Plan ([ashby-source-technical-plan.md](ashby-source-technical-plan.md), Revision 1).
- Greenhouse Phase 2.1 (PR #99) is merged on `main`.
