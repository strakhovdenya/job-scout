# Greenhouse Phase 1 Slice 1: core contracts, Firestore compatibility, and worker config

## Context

Problem: JobScout's ingestion contracts (`packages/core`), Firestore ingestion control documents (`packages/firestore`), and worker source resolver (`apps/worker/src/ingestion/config.ts`) only recognize `jobicy` and `himalayas`, blocking curated Greenhouse Job Board API integration.

Why it matters: Adding `greenhouse` at the contract layer first with strict board-token validation and backward-compatible Firestore control parsing enables offline adapter development without breaking existing production `ingestionControl/worker` documents.

After the task: `packages/core`, `packages/firestore`, and `apps/worker/src/ingestion/config.ts` accept validated `greenhouse` source settings, policies, identities (`boardToken:jobId`), and `workerConfig/active` entries while defaulting missing `greenhouse` counts/flags on pre-existing `ingestionControl` documents.

Boundary: Covers schemas, Firestore ingestion control/repository guards, and worker source settings resolution only. The Greenhouse HTTP adapter, feed runner wiring, and deduplication changes belong to Slices 2 and 3.

Prohibitions: Do not add runtime dependencies, Firestore composite indexes, TTL policies, `boards-api.eu.greenhouse.io` multi-host routing, or changes to `sourcePolicySchema.ai` (`'blocked'` remains unchanged per owner Option A). Do not commit real company board lists or personal data.

Public contract: Follows [greenhouse-source-prd.md](greenhouse-source-prd.md) (Approved 2026-12-30) and [greenhouse-source-technical-plan.md](greenhouse-source-technical-plan.md) (Approved 2026-12-30): `sourceKeySchema` includes `'greenhouse'`, `greenhouseFiltersSchema` validates 1..100 unique `boardToken` slugs (`^[a-z0-9][a-z0-9_-]{0,63}$`) and optional `departmentIncludeKeywords`, `greenhouseBudgetsSchema` enforces bounded page/byte/time limits (`maxStatusAttempts: 0`), `sourcePolicySchema` accepts official Greenhouse references with retention `'greenhouse_curated'`, and `workerJobConfigSchema` supports optional `sources.greenhouse`.

## Affects

- `packages/core/src/ingestion/attempt.ts`
- `packages/core/src/ingestion/observation.ts`
- `packages/core/src/ingestion/source-settings.ts`
- `packages/core/src/ingestion/run-contracts.ts`
- `packages/core/src/worker-config.ts`
- `packages/core/src/ingestion/source-settings.test.ts`
- `packages/core/src/ingestion/observation.test.ts`
- `packages/core/src/worker-config.test.ts`
- `packages/firestore/src/ingestion/documents.ts`
- `packages/firestore/src/ingestion/fence.ts`
- `packages/firestore/src/ingestion/run-repository.ts`
- `packages/firestore/src/ingestion/attempt-repository.ts`
- `packages/firestore/src/ingestion/repository.integration.test.ts`
- `apps/worker/src/ingestion/config.ts`
- `apps/worker/src/ingestion/config.test.ts`

## Docs to Read

- `docs/greenhouse-source-prd.md`, approved Phase 1 scope, invariants, and `AC-1`.
- `docs/greenhouse-source-technical-plan.md`, Phase 1 contracts and Firestore backward compatibility.
- `docs/engineering-standards.md`, strict TypeScript, Zod boundary validation, and KISS/YAGNI rules.

## Key Invariants

- INV-1 `boardToken` values match `^[a-z0-9][a-z0-9_-]{0,63}$` and contain no duplicates.
- INV-2 Greenhouse `externalId` values match `^[a-z0-9][a-z0-9_-]{0,63}:[1-9]\d{0,18}$`.
- INV-3 Pre-existing `ingestionControl` documents lacking `retainedCounts.greenhouse` or `deletionGaps.greenhouse` parse cleanly with defaults `0` and `false`.
- INV-4 Status-phase attempts for `greenhouse` are rejected in `attempt-repository.ts` (`maxStatusAttempts: 0`).
- INV-5 `sourcePolicySchema.ai` remains `z.literal('blocked')` and `export` remains `z.literal('blocked')`.

## Acceptance Criteria

- [ ] AC-1 [behavior] `sourceSettingsSchema` and `workerJobConfigSchema` accept valid `greenhouse` configurations with unique board tokens, optional `departmentIncludeKeywords`, consistent budgets, and official Greenhouse policy references. Verify: packages/core/src/worker-config.test.ts "accepts a valid workerJobConfig with greenhouse source enabled"
- [ ] AC-2 [behavior] `sourceSettingsSchema` rejects invalid Greenhouse board tokens (path traversal, uppercase, spaces), duplicate board tokens, non-official policy URLs, and inconsistent budgets. Verify: packages/core/src/ingestion/source-settings.test.ts "rejects invalid greenhouse board tokens, duplicate boards, and non-official references"
- [ ] AC-3 [behavior] `sourceIdentitySchema` accepts `boardToken:jobId` external IDs for `greenhouse` and rejects malformed values. Verify: packages/core/src/ingestion/observation.test.ts "validates greenhouse composite externalId format"
- [ ] AC-4 [behavior] `resolveSourceSettings` resolves an enabled, policy-valid `greenhouse` configuration to `fixture_ready` and blocks expired or missing policies. Verify: apps/worker/src/ingestion/config.test.ts "resolves enabled greenhouse settings and blocks expired policy"
- [ ] AC-5 [behavior] Firestore ingestion control parsing defaults missing `greenhouse` keys on legacy two-source documents and rejects `greenhouse` status-phase attempts. Verify: packages/firestore/src/ingestion/repository.integration.test.ts "parses legacy two-source ingestionControl without greenhouse keys and rejects greenhouse status attempts"

## Test Requirement

Independent test scope covers valid and invalid `greenhouse` contracts across `packages/core`, `apps/worker/src/ingestion/config.ts`, and `packages/firestore/src/ingestion/*` using synthetic `.example` or `acmecloud` tokens only. Record the protected tests and observed failures in the Test Engineer handoff.

- [ ] TR-1 [behavior] Core and worker config tests verify board-token validation, budget invariants, policy reference matching, and `workerJobConfigSchema` acceptance/rejection. Verify: packages/core/src/ingestion/source-settings.test.ts "accepts valid greenhouse settings and budgets"

## Definition of Done

Record frozen baseline verification, the final PR, and its latest head in the Implementation Engineer handoff.

- [ ] DOD-1 [ci] The format, lint, typecheck, test and build job succeeds on the PR head. Verify: ci "Format, lint, typecheck, test, build"

## Dependencies

None.

## Manual verification (owner, not gated)

No owner-run checks for Slice 1 (offline contracts only).
