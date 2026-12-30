# Technical plan: Curated Greenhouse Job Board Source (Phase 1)

- **Approved PRD:** [Curated Greenhouse Job Board Source (Phase 1)](greenhouse-source-prd.md) (Approved by owner, 2026-12-30)
- **Status:** Approved (owner, 2026-12-30)
- **Date:** 2026-12-30

## Existing architecture and affected modules

JobScout's production ingestion and ranking flow runs in `apps/worker/src/production-pipeline.ts`:
`workerConfig/active` (`packages/core/src/worker-config.ts`) → `resolvePermittedSources` (`apps/worker/src/ingestion/config.ts`) → `runIngestionPass` / `runFixtureFeed` (`apps/worker/src/ingestion/run.ts`, `run-feed.ts`) → `createIngestionRepository` (`packages/firestore/src/ingestion/*`) → `listActiveDatasetCandidates` → `deduplicateByVacancy` (`apps/worker/src/screening/deduplication.ts`) → `runDirectRanking` (ADR-008).

Concrete contract owners and affected modules:

| Package / Module                                                                                          | Responsibility for Greenhouse Phase 1                                                                                                                                                                                                                                                   |
| :-------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/ingestion/attempt.ts`                                                                  | Add `'greenhouse'` to `sourceKeySchema`.                                                                                                                                                                                                                                                |
| `packages/core/src/ingestion/observation.ts`                                                              | Validate Greenhouse `externalId` format (`"${boardToken}:${jobId}"`) in `sourceIdentitySchema`.                                                                                                                                                                                         |
| `packages/core/src/ingestion/source-settings.ts`                                                          | Add Greenhouse official references, `'greenhouse_curated'` retention, `greenhouseFiltersSchema`, `greenhouseBudgetsSchema`, and the `greenhouse` branch in `sourceSettingsSchema`. Keep `ai: z.literal('blocked')` unchanged (owner Option A).                                          |
| `packages/core/src/ingestion/run-contracts.ts`                                                            | Include `greenhouseFiltersSchema`, `greenhouseBudgetsSchema`, and `'greenhouse_curated'` policy snapshot validation in `snapshotSchema`.                                                                                                                                                |
| `packages/core/src/worker-config.ts`                                                                      | Add optional `greenhouse` source entry to `workerSourcesSchema` and update the at-least-one-enabled refinement.                                                                                                                                                                         |
| `packages/firestore/src/ingestion/documents.ts`, `fence.ts`, `run-repository.ts`, `attempt-repository.ts` | Extend `SOURCES` / `MAX_RECORDS` with `'greenhouse'`, forbid `phase: 'status'` for `'greenhouse'` (mirroring `'himalayas'`), and default missing `retainedCounts.greenhouse` / `deletionGaps.greenhouse` on existing `ingestionControl` docs for zero-migration backward compatibility. |
| `apps/worker/src/ingestion/config.ts`                                                                     | Add `greenhouse` to `SourceConfigSnapshot`, `EffectiveSourceSettings`, and `FeedSourceAdapter`.                                                                                                                                                                                         |
| `apps/worker/src/ingestion/sources/greenhouse-wire.ts`, `greenhouse-vacancy.ts`, `greenhouse.ts`          | New Greenhouse v1 JSON decoder, item normalizer + optional conservative department filter, and multi-board `FeedSourceAdapter`.                                                                                                                                                         |
| `apps/worker/src/ingestion/run-feed.ts`                                                                   | Dispatch `readGreenhousePage`, support per-board fault isolation (continue past a single failing board, fail source only when zero boards succeed).                                                                                                                                     |
| `apps/worker/src/production-pipeline.ts`                                                                  | Add `'greenhouse'` to `SOURCE_ORDER` and restrict `isAllowedTarget` to `https://boards-api.greenhouse.io/v1/boards/<configuredToken>/jobs`.                                                                                                                                             |
| `apps/worker/src/screening/deduplication.ts`                                                              | Prefer `destination.kind === 'employer_ats'` over `'aggregator'` on cross-source duplicates at comparable quality while preserving `alsoSeenOn`.                                                                                                                                        |

Unchanged modules: `apps/web`, `packages/agent`, `infra/terraform`, `packages/firestore/src/worker-store.ts` (already validates via `workerJobConfigSchema` and reads `ingestionVacancies` generically). Zero new npm dependencies and zero Firestore composite indexes.

## Contracts, data and state

### 1. Core schemas (`packages/core`)

- **`sourceKeySchema`:** `z.enum(['jobicy', 'himalayas', 'greenhouse'])`.
- **`greenhouseBoardTokenSchema`:** `z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)`.
- **`sourceIdentitySchema` (`observation.ts`):** When `source === 'greenhouse'`, require `externalId` matching `/^[a-z0-9][a-z0-9_-]{0,63}:[1-9]\d{0,18}$/u`. `deriveRecordId('greenhouse', externalId)` stays unchanged and deterministic.
- **`sourcePolicySchema` (`source-settings.ts`):**
  - `isOfficialReference('greenhouse', ref)` allows `docs.greenhouse.io`, `developers.greenhouse.io`, `www.greenhouse.com`, `greenhouse.com`, `boards.greenhouse.io`, and `job-boards.greenhouse.io`.
  - `retention` enum adds `'greenhouse_curated'` (matched strictly to `source === 'greenhouse'`).
  - `export: z.literal('blocked')` and `ai: z.literal('blocked')` remain unchanged.
- **`greenhouseFiltersSchema`:**
  ```ts
  export const greenhouseFiltersSchema = z.strictObject({
    boards: z
      .array(greenhouseBoardTokenSchema)
      .min(1)
      .max(100)
      .refine((boards) => new Set(boards).size === boards.length, {
        error: 'Duplicate Greenhouse board tokens are not allowed',
      }),
    departmentIncludeKeywords: z.array(nonblankText(64)).max(32).optional(),
  });
  ```
- **`greenhouseBudgetsSchema`:**
  - `maxPages`: `1..100` (1 page = 1 board; must be `<= 100`),
  - `maxRecords`: `1..2_500`,
  - `maxFeedAttempts`: `1..200` (up to `maxPages * 2` with `maxRetries: 1`),
  - `maxStatusAttempts: z.literal(0)`, `maxStatusBodyBytes: z.literal(0)`, `maxStatusBytes: z.literal(0)`,
  - `maxAttempts`: `1..200`,
  - `maxFeedBodyBytes`: `<= 4 * MEBIBYTE`,
  - `maxFeedBytes`: `<= 64 * MEBIBYTE`, `maxBytes`: `<= 64 * MEBIBYTE`,
  - `maxElapsedMs`: `<= 360_000`, `feedElapsedMs`: `<= 300_000`,
  - `attemptTimeoutMs`: `<= 15_000`, `minRequestSpacingMs`: `>= 1_000`,
  - `maxRetainedRecords`: `<= 2_800`, `confirmationIntervalMs`: `<= 86_400_000`, `maxRetries: z.literal(1)`.
  - Consistency refine mirrors `himalayasBudgetsSchema` (`feedElapsedMs <= maxElapsedMs`, `maxFeedAttempts <= maxAttempts`, `maxFeedBodyBytes <= maxFeedBytes`, `maxFeedBytes <= maxBytes`).
- **`sourceSettingsSchema` (`greenhouse` branch):**
  - `source: z.literal('greenhouse')`,
  - `hostname: z.literal('boards-api.greenhouse.io')`,
  - `feedEndpoint: z.literal('https://boards-api.greenhouse.io/v1/boards')`,
  - `filters: greenhouseFiltersSchema`,
  - `budgets: greenhouseBudgetsSchema`.

### 2. Wire decoding, department filter, and normalization (`apps/worker/src/ingestion/sources/greenhouse*`)

- **Request URL (`greenhouseFeedRequest`):** For `boardIndex = pageNumber - 1` (`1 <= pageNumber <= filters.boards.length`), build `${settings.feedEndpoint}/${boardToken}/jobs?content=true`.
- **Wire decoder (`greenhouse-wire.ts`):**
  - Parse UTF-8 JSON with `{ fatal: true }`; validate `{ jobs: unknown[] }`.
  - Apply optional `departmentIncludeKeywords` **before** item cap enforcement (or track filtered count separately) so non-engineering departments (`Sales`, `Legal`, `HR`) do not consume `maxRecords` or create `invalidItems`:
    - If `departmentIncludeKeywords` is undefined or empty, keep all jobs.
    - Otherwise, if a job's `departments` array is missing, non-array, or empty, **keep** the job (conservative fail-open).
    - If `departments` has entries, keep the job if at least one department's `name` (case-insensitive substring) matches any keyword.
  - Truncate kept raw jobs to `remainingItems` (`Math.min(kept.length, remainingItems)`) so a single large board never triggers `over_delivery` across a multi-board pass; `next` is `{ kind: 'page', value: pageNumber + 1 }` while `pageNumber < boards.length` and `remainingItems > kept.length`, else `null`.
- **Normalizer (`greenhouse-vacancy.ts`):**
  - Validate each job individually with Zod (`id: positive int`, `title: non-blank`, `absolute_url: httpsUrlSchema`). Invalid items return `{ ok: false }` (quarantined individually).
  - `identity`: `{ source: 'greenhouse', externalId: "${boardToken}:${job.id}", recordId: deriveRecordId('greenhouse', externalId) }`.
  - `employerName`: trimmed `company_name` if non-blank, otherwise `boardToken`.
  - `sourceEmployerKey`: `boardToken`.
  - `description`: decode HTML entities + strip tags via existing `normalizeDescription(content)`.
  - `locationText` / `workLocation`: if `location?.name` is non-blank, set `locationText = location.name.trim()` and `workLocation = { kind: 'wording', text: locationText }`; otherwise `null` / `{ kind: 'unknown' }`.
  - `postingLanguage`: if `language` is a valid 2-letter/BCP-47 tag (e.g. `en`, `de`), `{ kind: 'stated', code: language.toLowerCase(), field: 'language' }`; `requiredLanguages` and `contractualEligibility` are **always** `{ kind: 'unknown' }`.
  - `application`: `{ destination: { kind: 'employer_ats', url: absolute_url }, applicationEmail: null, generalContactEmail: null }`.
  - `sourcePublishedAt` / `sourceUpdatedAt`: parse ISO-8601 offsets from `first_published` / `updated_at` via the same defensive timestamp parser as Himalayas.

### 3. Backward-compatible Firestore persistence (`packages/firestore/src/ingestion/*`)

- `documents.ts`: Add `'greenhouse'` to `SOURCES` and `MAX_RECORDS`. In `parseControl`, allow `retainedCounts.greenhouse` and `deletionGaps.greenhouse` to be absent on pre-existing `ingestionControl` documents (defaulting to `0` and `false`) so production deploys require zero manual Firestore migration.
- `fence.ts`: Initialize `retainedCounts` and `deletionGaps` for all `SOURCES`; include `MAX_RECORDS.greenhouse` in scan limit and cost calculation.
- `run-repository.ts` & `attempt-repository.ts`: Accept `'greenhouse'` wherever `SourceKey` is checked; reject `phase === 'status'` for `'greenhouse'` (same guard as `'himalayas'`).

### 4. Cross-source deduplication (`apps/worker/src/screening/deduplication.ts`)

- Keep existing matching keys (`url:` and `et:<employer>|<title>`) and `alsoSeenOn` tracking.
- Refine default `qualityScore(vacancy)` (or `isPreferred`):
  - Add a modest bonus for `destination?.kind === 'employer_ats'` (e.g. `+500_000` — enough to beat `'aggregator'` when location tiers match or are close, while still allowing a substantially richer structured-location record to win if needed, or explicitly preferring `employer_ats` whenever description is present). Exact rule: `locationScore * 1_000_000 + atsBonus + descriptionLength` where `atsBonus = destination?.kind === 'employer_ats' ? 1_500_000 : 0` ensures a valid Greenhouse listing with full description beats a Himalayas/Jobicy aggregator repost, while an empty-description record never overrides a full one.

## Reliability, security and resource use

- **SSRF & path safety:**
  - `boardToken` validated by strict regex `^[a-z0-9][a-z0-9_-]{0,63}$` at config load (`packages/core`).
  - `production-pipeline.ts` `isAllowedTarget` verifies `source === 'greenhouse' && phase === 'feed'`, `url.origin === 'https://boards-api.greenhouse.io'`, and exact `url.pathname === "/v1/boards/${token}/jobs"` where `token` is in `settings.filters.boards`.
  - Redirects remain disabled (`redirect: 'error'` / `attemptFailureSchema`), and DNS lookup blocks private/link-local IPs via existing `http.ts`.
- **Per-board fault isolation (`run-feed.ts` + `greenhouse.ts`):**
  - If a single board fails with an isolated board error (`http_error` such as `404`, `provider_unavailable`, `invalid_envelope`, `invalid_media_type`, `body_limit`, `timeout`, `transport`), `readGreenhousePage` returns `{ ok: true, returnedCount: 0, items: [], next: nextBoardCursor, skippedBoardError: error.kind }` so `runFixtureFeed` advances to the next board without aborting the run.
  - Fatal/security/control errors (`cancelled`, `access_denied`, `address_blocked`, `redirect`, `item_cap`, `invalid_cursor`) still stop immediately.
  - `runFixtureFeed` tracks `succeededBoards` (incremented on every non-skipped Greenhouse page, including valid empty `{ jobs: [] }`) and `lastSkippedBoardError`. If the loop exhausts all boards with `succeededBoards === 0 && lastSkippedBoardError !== null`, return `feedConclusion([lastSkippedBoardError], false, 'greenhouse')` so a total Greenhouse outage fails visibly rather than silently reporting `exhausted`.
- **Budgets & Free Tier:**
  - 72 boards × 1s spacing ≈ 75–100s wall time (`< 5%` of `2400s` Cloud Run Job timeout, `< 1%` monthly Cloud Run Free Tier).
  - Sequential decoding releases each board's JSON before fetching the next (stays well below `512Mi`).
  - Optional `departmentIncludeKeywords` + `contentHash` unchanged-skip + ADR-008 `reusedCount` protect Firestore `20k` writes/day and Gemini daily RPD.
- **Explicit prohibitions:**
  - Do not add `boards-api.eu.greenhouse.io`, XML parsers, new npm packages, Firestore composite indexes, TTL policies, or `policy.ai` schema changes.
  - Do not commit real company lists, real vacancy payloads, or recruiter contacts to Git.
  - Do not modify `apps/web`, `packages/agent`, or `infra/terraform`.

## Implementation phases

### Phase 1 (Slice 1): Core contracts, Firestore compatibility & worker config

- **Goal and affects:** Extend `SourceKey`, `SourcePolicy`, `SourceSettings`, `WorkerJobConfig`, and Firestore ingestion control/repository guards for `'greenhouse'` with zero-migration backward compatibility.
  - Files: `packages/core/src/ingestion/attempt.ts`, `observation.ts`, `source-settings.ts`, `run-contracts.ts`, `packages/core/src/worker-config.ts`, `packages/firestore/src/ingestion/documents.ts`, `fence.ts`, `run-repository.ts`, `attempt-repository.ts`, `apps/worker/src/ingestion/config.ts`.
- **Dependencies:** Approved PRD (Done).
- **Tasks:**
  1. Add `'greenhouse'` to `sourceKeySchema`, `sourceIdentitySchema` (`boardToken:jobId`), `sourcePolicySchema` (official refs + `'greenhouse_curated'`), `greenhouseFiltersSchema`, `greenhouseBudgetsSchema`, `sourceSettingsSchema`, `run-contracts.ts`, and `workerJobConfigSchema`.
  2. Update `packages/firestore/src/ingestion/*` (`SOURCES`, `MAX_RECORDS`, status-phase block for `'greenhouse'`, backward-compatible default `0`/`false` for missing `greenhouse` keys in existing `ingestionControl` docs).
  3. Update `apps/worker/src/ingestion/config.ts` types and `resolveSourceSettings` for `'greenhouse'`.
- **Tests and documentation:** Unit tests in `packages/core/src/ingestion/source-settings.test.ts`, `observation.test.ts`, `worker-config.test.ts`, `apps/worker/src/ingestion/config.test.ts`, and backward-compatible control parsing test in `packages/firestore`.
- **Done when:** `AC-1` passes offline; existing `jobicy`/`himalayas` unit and emulator tests pass without regression.

### Phase 2 (Slice 2): Offline Greenhouse adapter, per-board fault isolation & production pipeline wiring

- **Goal and affects:** Deliver full offline-tested Greenhouse ingestion end-to-end inside `apps/worker`.
  - Files: `apps/worker/src/ingestion/sources/greenhouse-wire.ts`, `greenhouse-vacancy.ts`, `greenhouse.ts`, `apps/worker/src/ingestion/test-fixtures/greenhouse-feed/*`, `apps/worker/src/ingestion/run-feed.ts`, `apps/worker/src/production-pipeline.ts`.
- **Dependencies:** Phase 1 merged.
- **Tasks:**
  1. Implement `greenhouse-wire.ts` (UTF-8 JSON decode, envelope validation, optional fail-open `departmentIncludeKeywords` filter, `remainingItems` cap).
  2. Implement `greenhouse-vacancy.ts` (item-level Zod validation, `boardToken:id` identity, HTML-escaped description normalization, verbatim `location.name`, `language` → `postingLanguage`, `absolute_url` → `employer_ats`, null emails).
  3. Implement `greenhouse.ts` (`greenhouseFeedRequest`, `readGreenhousePage`, isolated per-board error handling) and wire into `run-feed.ts` (track `succeededBoards` so zero-healthy-boards fails cleanly).
  4. Wire `'greenhouse'` into `production-pipeline.ts` (`SOURCE_ORDER` and strict `isAllowedTarget` check against `settings.filters.boards`).
- **Tests and documentation:** `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` (synthetic `.example` fixtures covering HTML-escaped descriptions, invalid item quarantine, department filter match/mismatch/empty, multi-board iteration, `404`/`5xx` board isolation, zero-healthy-boards failure, `maxRecords` cap) and `production-pipeline.test.ts` (SSRF boundaries + multi-source offline run).
- **Done when:** `AC-2`, `AC-3`, `AC-4`, `AC-5`, and `AC-6` pass offline.

### Phase 3 (Slice 3): Cross-source deduplication preference (`employer_ats`) & docs sync

- **Goal and affects:** Prefer direct `employer_ats` links over aggregator reposts during cross-source deduplication and synchronize architecture/local-dev docs.
  - Files: `apps/worker/src/screening/deduplication.ts`, `apps/worker/src/screening/deduplication.test.ts`, `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`.
- **Dependencies:** Phase 2 merged.
- **Tasks:**
  1. Update `qualityScore` in `apps/worker/src/screening/deduplication.ts` to prefer `employer_ats` over `aggregator` when description is present, preserving `alsoSeenOn`.
  2. Add unit tests in `deduplication.test.ts` covering Greenhouse vs Himalayas/Jobicy duplicates.
  3. Update `docs/architecture.md`, `docs/local-development.md`, and `docs/roadmap.md` to reflect Greenhouse Phase 1.
- **Tests and documentation:** `deduplication.test.ts`, full `pnpm check` and `pnpm build`.
- **Done when:** `AC-7` and `AC-8` pass; ready for owner's manual live dry-run with curated Firestore `workerConfig/active`.

## Traceability and unresolved decisions

| PRD Criterion | Phase / Slice | Verification Evidence                                                                                                                   |
| :------------ | :------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-1`        | Phase 1       | Core & worker config unit tests (`source-settings.test.ts`, `worker-config.test.ts`, `config.test.ts`) + Firestore backward-compat test |
| `AC-2`        | Phase 2       | `greenhouse-feed.test.ts` (valid decode, HTML-escaped content, invalid item quarantine)                                                 |
| `AC-3`        | Phase 2       | `greenhouse-feed.test.ts` (`boardToken:id`, `employer_ats`, `postingLanguage`, unknown eligibility, null emails)                        |
| `AC-4`        | Phase 2       | `greenhouse-feed.test.ts` (department filter match, mismatch, empty/missing departments)                                                |
| `AC-5`        | Phase 2       | `greenhouse-feed.test.ts` (multi-board loop, `404`/`5xx` isolation, zero-healthy-boards failure, caps)                                  |
| `AC-6`        | Phase 2       | `production-pipeline.test.ts` (SSRF allowlist for configured board tokens, rejects unconfigured tokens/hosts/redirects)                 |
| `AC-7`        | Phase 3       | `deduplication.test.ts` (`employer_ats` wins over `aggregator`, `alsoSeenOn` preserved)                                                 |
| `AC-8`        | Phase 3       | `pnpm check`, `pnpm build`, diff review confirming zero real company lists or personal data in Git                                      |

### Complexity decisions recorded

- **Reusing `FeedSourceAdapter` page cursor for multi-board iteration:** Chosen over building a separate `MultiBoardSourceAdapter` interface — eliminates duplicate retry/spacing/budget/lease code in `run-feed.ts`.
- **Backward-compatible `ingestionControl` parsing in `packages/firestore`:** Retained as necessary complexity so deploying Phase 1 to production does not crash on the existing `ingestionControl/worker` document.
- **Rejected complexity:** Parallel board fetching (unnecessary latency optimization that risks Greenhouse throttling), `boards-api.eu.greenhouse.io` multi-host routing, and `policy.ai` schema migration.

### Unresolved decisions

None — no new ADRs or external dependencies are required. Owner approval of this technical plan authorizes decomposing the three phases into GitHub Issues (`issues` skill) and starting Phase 1 (`test-engineer` → `implementation-engineer`).
