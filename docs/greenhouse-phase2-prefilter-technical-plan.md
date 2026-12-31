# Technical plan: Greenhouse Phase 2 (Two-Step Strategy) & Cross-Source Pre-Ranking Filter

- **Approved PRD:** [Greenhouse Phase 2 & Cross-Source Pre-Ranking Filter](greenhouse-phase2-prefilter-prd.md) (Approved by owner, 2026-12-30)
- **Status:** Approved (owner, 2026-12-30)
- **Date:** 2026-12-30

## Existing architecture and affected modules

Production execution runs in `apps/worker/src/production-pipeline.ts`:
`workerConfig/active` → `resolvePermittedSources` → `runIngestionPass` (`run-feed.ts` → `sources/greenhouse*.ts`) → `listActiveDatasetCandidates` (`worker-store.ts`) → `deduplicateByVacancy` (`screening/deduplication.ts`) → **[NEW] `prefilterCandidates` (`screening/prefilter.ts`)** → `runDirectRanking` → `saveWorkerRunSummary`.

Concrete contract owners and affected modules:

| Package / Module                                                       | Responsibility                                                                                                                                                                                                                                                                                |
| :--------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/ingestion/source-settings.ts`                       | Extend `greenhouseFiltersSchema` with optional `departmentExcludeKeywords`, `locationIncludeKeywords`, `titleExcludeKeywords`; extend `greenhouseBudgetsSchema` with optional `maxDetailFetches` (`1..500`).                                                                                  |
| `packages/core/src/ingestion/run-contracts.ts`                         | Mirror the new optional Greenhouse filter/budget fields in policy/settings snapshots (automatically inherited if referencing `greenhouseFiltersSchema` / `greenhouseBudgetsSchema`).                                                                                                          |
| `packages/core/src/worker-config.ts`                                   | Add `workerPrefilterSchema` (`titleExcludeKeywords`, `locationIncludeKeywords`), add optional `prefilter` to `workerJobConfigSchema`, and add `prefilteredCount: z.int().min(0).default(0)` to `workerRunSummarySchema`.                                                                      |
| `apps/worker/src/screening/prefilter.ts` _(new)_                       | Pure cross-source pre-ranking filter using safe token-boundary normalized matching (no regex/ReDoS), fail-open on unknown/missing location, returning `{ items, prefilteredCount }`.                                                                                                          |
| `apps/worker/src/ingestion/sources/greenhouse-filter.ts` _(new)_       | Dedicated Greenhouse pre-detail filter evaluating `departmentIncludeKeywords` (fail-open on empty), `departmentExcludeKeywords`, `locationIncludeKeywords` (fail-open on empty), and `titleExcludeKeywords` on lightweight index items.                                                       |
| `apps/worker/src/ingestion/sources/greenhouse-wire.ts`                 | Split lightweight board index decoding (`decodeGreenhouseIndexPage`, no `?content=true`) and single job detail decoding (`decodeGreenhouseJobDetail`).                                                                                                                                        |
| `apps/worker/src/ingestion/sources/greenhouse.ts`                      | Orchestrate Greenhouse's two-step strategy: `GET /v1/boards/<token>/jobs` (via durable `get`) → `filterGreenhouseIndexJob` (`greenhouse-filter.ts`) → `GET /v1/boards/<token>/jobs/<jobId>` (via injected SSRF-guarded `fetchDetail`) with per-job fault isolation and bounded detail budget. |
| `apps/worker/src/ingestion/config.ts` & `run-feed.ts`                  | Pass optional `fetchDetail` seam and remaining detail budget into `readGreenhousePage` without altering `jobicy` or `himalayas`.                                                                                                                                                              |
| `apps/worker/src/production-pipeline.ts`                               | Wire `prefilterCandidates` between `deduplicateByVacancy` and `runDirectRanking`, persist `prefilteredCount` in `workerRuns`, extend `isAllowedTarget` for `/v1/boards/<configuredToken>/jobs/<numericId>`, and wire `fetchDetail` through existing `createHttpAttempt`.                      |
| `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md` | Document cross-source `prefilter`, `prefilteredCount`, and Greenhouse Phase 2 two-step strategy (synthetic examples only).                                                                                                                                                                    |

Unchanged modules: `apps/web`, `packages/agent`, `packages/firestore` (schemas/indexes unchanged; `workerRuns` backward-compatible via `.default(0)`), `infra/terraform`, `jobicy.ts`, `himalayas.ts`. Zero new npm dependencies.

## Contracts, data and state

### 1. Core schemas (`packages/core`)

- **Shared safe keyword array bounds:**
  - `departmentExcludeKeywords`: `z.array(nonblankText(64)).max(32).optional()`
  - `locationIncludeKeywords`: `z.array(nonblankText(64)).max(64).optional()`
  - `titleExcludeKeywords`: `z.array(nonblankText(64)).max(100).optional()`
- **`greenhouseFiltersSchema` (`packages/core/src/ingestion/source-settings.ts`):**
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
    departmentExcludeKeywords: z.array(nonblankText(64)).max(32).optional(),
    locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
    titleExcludeKeywords: z.array(nonblankText(64)).max(100).optional(),
  });
  ```
- **`greenhouseBudgetsSchema` (`packages/core/src/ingestion/source-settings.ts`):**
  - Add optional `maxDetailFetches: positiveInt.max(500).optional()` (defaults to `300` in worker when omitted).
- **`workerPrefilterSchema` & `workerJobConfigSchema` (`packages/core/src/worker-config.ts`):**
  ```ts
  export const workerPrefilterSchema = z.strictObject({
    titleExcludeKeywords: z.array(nonblankText(64)).max(100).optional(),
    locationIncludeKeywords: z.array(nonblankText(64)).max(64).optional(),
  });
  ```
  - Added as `prefilter: workerPrefilterSchema.optional()` on `workerJobConfigSchema`.
- **`workerRunSummarySchema` (`packages/core/src/worker-config.ts`):**
  - Add `prefilteredCount: z.int().min(0).default(0)`. Old Firestore `workerRuns` docs missing the field parse cleanly as `0`.

### 2. Token-boundary-safe keyword matching (no Regex / no ReDoS)

Both `apps/worker/src/screening/prefilter.ts` and `apps/worker/src/ingestion/sources/greenhouse-filter.ts` use the same deterministic normalization rule:

- Normalize text by lowercasing, replacing runs of non-letter/non-digit characters (`[^\p{L}\p{N}]+` with `/gu`) with a single space, and trimming:
  - `"Lead RF Test & Integration Engineer"` → `"lead rf test integration engineer"`
  - `"Full-Stack Engineer"` → `"full stack engineer"`
  - `"Barcelona; Berlin, Germany"` → `"barcelona berlin germany"`
- Match a normalized keyword `kw` against normalized `text` via whole-token boundary padding:
  - `` ` ${text} `.includes(` ${kw} `) ``
- Why this matters:
  - `"rf"` matches `"Lead RF Test & Integration Engineer"`, and does **not** falsely match `"Performance Engineer"` or `"Interface Developer"`.
  - `"vp"` matches `"VP of Engineering"`, and does **not** falsely match `"DevOps"` or `"MVP"`.
  - `"data scientist"` matches `"Data Scientist, Enterprise Analytics"`.
  - `"principal"` and `"architect"` match `"Principal Engineer"` and `"Solutions Architect"`.
  - Zero user-supplied `RegExp`, zero ReDoS risk, `O(N * K)` in-memory (< 10 ms for 2,800 candidates).

### 3. Cross-source pre-ranking filter (`apps/worker/src/screening/prefilter.ts`)

```ts
export interface PrefilterResult<T> {
  readonly items: readonly T[];
  readonly prefilteredCount: number;
}

export function prefilterCandidates<T extends { readonly vacancy: IngestedVacancy }>(
  items: readonly T[],
  prefilter: WorkerPrefilter | undefined,
): PrefilterResult<T>;
```

Rules per candidate:

1. If `prefilter` is undefined or both keyword lists are empty → return `{ items, prefilteredCount: 0 }`.
2. **Title exclusion:** If `titleExcludeKeywords` is non-empty and `vacancy.content.title` matches any keyword → exclude (`prefilteredCount += 1`).
3. **Location inclusion (fail-open):** If `locationIncludeKeywords` is non-empty:
   - If `vacancy.content.workLocation.kind === 'worldwide'` → keep.
   - Build searchable location string from `vacancy.content.locationText` and (when `workLocation.kind === 'countries'`) `workLocation.values.join(' ')`.
   - If searchable location string is empty/blank → **keep** (fail-open on unknown location).
   - Otherwise keep iff at least one keyword matches.

Wired in `apps/worker/src/production-pipeline.ts` right after `deduplicateByVacancy(candidates)` and before `runDirectRanking(...)`.

### 4. Dedicated Greenhouse two-step strategy (`apps/worker/src/ingestion/sources/greenhouse*.ts`)

- **Step 1 — Lightweight board index (`greenhouseFeedRequest`):**
  - URL changes from `${feedEndpoint}/${boardToken}/jobs?content=true` to `${feedEndpoint}/${boardToken}/jobs` (**no `?content=true`**).
  - Runs through the existing durable `get` (`runDurableAttempt`), preserving board-level spacing (`minRequestSpacingMs`), durable receipts, and per-board fault isolation (`404`/`5xx`/`timeout`/`body_limit`).
  - Even 720-job boards (`stripe`) drop from `~5.7 MiB` to `~350–500 KiB`, fitting easily under `maxFeedBodyBytes = 4 MiB`.
- **Step 2 — Pre-detail filtering (`greenhouse-filter.ts`):**
  - Evaluates each lightweight index item:
    1. `departmentIncludeKeywords` (fail-open if `departments` missing/empty).
    2. `departmentExcludeKeywords` (if `departments` present and any department matches → exclude).
    3. `locationIncludeKeywords` (fail-open if `location?.name` missing/blank).
    4. `titleExcludeKeywords` (if `title` matches → exclude).
  - Truncate surviving items to `Math.min(remainingItems, remainingDetailBudget)`.
- **Step 3 — Detail fetch (`greenhouseDetailRequest` + `fetchDetail`):**
  - If a surviving item already carries a non-blank `content` string (e.g., synthetic inline fixtures), normalize directly without an extra HTTP call.
  - Otherwise fetch `GET https://boards-api.greenhouse.io/v1/boards/${boardToken}/jobs/${jobId}` via injected `fetchDetail` (which uses the **same** `createHttpAttempt` SSRF/DNS/TLS/timeout/body-limit guard in `production-pipeline.ts`, without creating 300 extra Firestore attempt-journal transactions).
  - **Per-job fault isolation:** If a detail fetch returns an isolated error (`http_error`, `provider_unavailable`, `invalid_envelope`, `invalid_media_type`, `body_limit`, `timeout`, `transport`), skip that single job (do not abort the board or run) and continue to the next surviving job.
  - Fatal/control errors (`cancelled`, `access_denied`, `address_blocked`, `redirect`) still abort immediately.
  - Normalize the fetched detail JSON with existing `normalizeGreenhouseVacancy`.

### 5. SSRF boundary update (`apps/worker/src/production-pipeline.ts`)

In `isAllowedTarget`:

- For `source === 'greenhouse' && phase === 'feed'`:
  - Require `url.origin === 'https://boards-api.greenhouse.io'`.
  - Allow exact `url.pathname === "/v1/boards/${token}/jobs"` **OR** `^/v1/boards/${token}/jobs/[1-9]\d{0,18}$` where `token` is in `settings.filters.boards`.
  - Reject unconfigured tokens, non-numeric IDs, path traversal (`..`), extra segments, other hosts, and redirects.

## Reliability, security and resource use

- **SSRF & security:** `fetchDetail` runs through `createHttpAttempt` with `isAllowedTarget`, DNS private-IP blocking, `redirect: 'error'`, `attemptTimeoutMs`, and `maxFeedBodyBytes`. Zero new network paths bypass `createHttpAttempt`.
- **Free Tier protection:**
  - Lightweight board index reduces total Greenhouse download volume by ~80–90% and unlocks `> 4 MiB` boards within `512Mi` RAM.
  - Detail fetches do not create per-job Firestore attempt documents (saving hundreds of Firestore writes/day).
  - `maxDetailFetches` (default `300`, max `500`) bounds total detail HTTP calls per run so wall-clock time stays well under the `2400s` Cloud Run Job timeout.
  - Cross-source `prefilter` runs in-memory before `runDirectRanking`, directly saving Gemini daily RPD.
- **Explicit prohibitions:** No regex from Firestore config, no real company lists or personal data in Git, no changes to `jobicy.ts` / `himalayas.ts` / `apps/web` / `packages/agent` / `infra/terraform`, no new npm dependencies.

## Implementation phases

### Phase 1 (Slice 1): Core filter contracts & cross-source pre-ranking filter

- **Goal and affects:** Add `prefilter` + `prefilteredCount` + extended Greenhouse filter/budget schemas to `packages/core`, implement `apps/worker/src/screening/prefilter.ts`, and wire into `apps/worker/src/production-pipeline.ts`.
  - Files: `packages/core/src/worker-config.ts`, `packages/core/src/ingestion/source-settings.ts`, `apps/worker/src/screening/prefilter.ts`, `apps/worker/src/screening/prefilter.test.ts`, `apps/worker/src/production-pipeline.ts`, `apps/worker/src/production-pipeline.test.ts`, `packages/core/src/worker-config.test.ts`, `packages/core/src/ingestion/source-settings.test.ts`.
- **Dependencies:** Approved PRD (Done).
- **Tasks:**
  1. Extend `greenhouseFiltersSchema`, `greenhouseBudgetsSchema`, `workerJobConfigSchema` (`prefilter`), and `workerRunSummarySchema` (`prefilteredCount` with `.default(0)`).
  2. Implement `apps/worker/src/screening/prefilter.ts` with token-boundary-safe matching and fail-open location handling.
  3. Wire `prefilterCandidates` into `executeProductionPipeline` between `deduplicateByVacancy` and `runDirectRanking`, recording `prefilteredCount` in `workerRuns` and structured logs.
- **Done when:** `AC-1` and `AC-5` pass offline; backward compatibility verified for configs without `prefilter` and `workerRuns` without `prefilteredCount`.

### Phase 2 (Slice 2): Dedicated Greenhouse two-step strategy (`greenhouse-filter.ts` + detail fetch + SSRF + docs)

- **Goal and affects:** Move Greenhouse to its dedicated two-step strategy (`list` → `greenhouse-filter.ts` → `fetchDetail`) with SSRF detail-path allowlisting and docs sync.
  - Files: `apps/worker/src/ingestion/sources/greenhouse-filter.ts`, `greenhouse-wire.ts`, `greenhouse.ts`, `apps/worker/src/ingestion/config.ts`, `apps/worker/src/ingestion/run-feed.ts`, `apps/worker/src/production-pipeline.ts`, `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts`, `apps/worker/src/production-pipeline.test.ts`, `docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`.
- **Dependencies:** Phase 1 merged.
- **Tasks:**
  1. Implement `apps/worker/src/ingestion/sources/greenhouse-filter.ts` (department include/exclude, location include fail-open, title exclude).
  2. Update `greenhouse-wire.ts` and `greenhouse.ts` for lightweight `/jobs` listing (no `?content=true`) + per-job `/jobs/<id>` detail fetching via `fetchDetail` with per-job fault isolation and `maxDetailFetches` cap.
  3. Extend `isAllowedTarget` and wire `fetchDetail` through `createHttpAttempt` in `production-pipeline.ts` and `run-feed.ts`.
  4. Sync `docs/architecture.md`, `docs/local-development.md`, and `docs/roadmap.md`.
- **Done when:** `AC-2`, `AC-3`, `AC-4`, and `AC-6` pass offline; `pnpm check` and `pnpm build` pass.

## Traceability and complexity decisions

| PRD Criterion | Phase / Slice | Verification Evidence                                                                                                                                                                             |
| :------------ | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AC-1`        | Phase 1       | `worker-config.test.ts`, `source-settings.test.ts` (new optional fields, backward-compat defaults, bounds)                                                                                        |
| `AC-2`        | Phase 2       | `greenhouse-feed.test.ts` (`greenhouse-filter.ts` department/location/title + fail-open + multi-location)                                                                                         |
| `AC-3`        | Phase 2       | `greenhouse-feed.test.ts` (lightweight `/jobs` → filter → `/jobs/<id>` detail fetch + per-job fault isolation + detail cap)                                                                       |
| `AC-4`        | Phase 2       | `production-pipeline.test.ts` (`isAllowedTarget` allows `/jobs` and `/jobs/<numericId>`, rejects unconfigured/non-numeric/redirects)                                                              |
| `AC-5`        | Phase 1       | `prefilter.test.ts`, `production-pipeline.test.ts` (excludes `Principal`, `Architect`, `Data Scientist`, `Lead RF Test & Integration Engineer` across all 3 sources; `prefilteredCount` recorded) |
| `AC-6`        | Phase 2       | `pnpm check`, `pnpm build`, diff hygiene check (zero real company lists or personal data in Git)                                                                                                  |

### Complexity decisions recorded

- **Token-boundary normalized matching (`" " + text + " "`) instead of raw `.includes()` or `RegExp`:** Prevents false positives on short tokens (`"rf"` vs `"performance"`, `"vp"` vs `"devops"`) while keeping zero ReDoS risk.
- **Injected `fetchDetail` reusing `createHttpAttempt` instead of durable Firestore attempt journals per job detail:** Preserves full SSRF/TLS/timeout/body-limit protection while avoiding 300+ extra Firestore journal transactions per run.
- **Rejected complexity (YAGNI):** Persistent `updated_at` cross-run detail skip-cache in Phase 2 (can be added later only if detail fetch duration becomes a bottleneck; with `locationIncludeKeywords` + `titleExcludeKeywords`, filtered detail count per run is already small).

### Unresolved decisions

None — ready for owner approval of this technical plan, after which we can decompose into 2 GitHub Issues (Slice 1 and Slice 2) and start Slice 1.

---

## Phase 2.1 Amendment (2026-12-31)

- **Approved PRD:** [Greenhouse Phase 2 & Cross-Source Pre-Ranking Filter — Phase 2.1 Amendment](greenhouse-phase2-prefilter-prd.md#phase-21-amendment-2026-12-31)
- **Status:** Approved (owner, 2026-12-31)

### 1. Schema extensions (`packages/core`)

- Add `titleIncludeKeywords: z.array(nonblankText(64)).max(64).optional()` to:
  - `greenhouseFiltersSchema` in `packages/core/src/ingestion/source-settings.ts`
  - `workerPrefilterSchema` in `packages/core/src/worker-config.ts`
- No Firestore schema migrations, no index changes, and no new npm dependencies.

### 2. Greenhouse `/departments` lightweight index (`greenhouse.ts`, `greenhouse-wire.ts`)

- `greenhouseFeedRequest` switches from `${settings.feedEndpoint}/${boardToken}/jobs` to `${settings.feedEndpoint}/${boardToken}/departments`.
- `decodeGreenhouseIndexPage` parses `{ departments: [...] }`:
  - Each department entry has optional `id` (`number | null`), `name` (`string`), and `jobs` (`unknown[]`).
  - A department is treated as a **real** department iff `id !== null`, `name` is non-blank, and `normalizeForTokenMatch(name) !== 'no department'`.
  - Flatten jobs across departments in first-seen order, deduplicating by positive integer `job.id`:
    - Attach `departments: [{ name }, ...]` containing all distinct real department names for that job (or `[]` if only under `"No Department"` / `id: null`).
    - Jobs with invalid/non-numeric `id` are preserved as-is so downstream validation diagnostics remain deterministic.
  - Evaluate `matchesGreenhouseIndexFilter` on each deduplicated job before applying `remainingItems` and before fetching `/v1/boards/<token>/jobs/<jobId>`.

### 3. Positive `titleIncludeKeywords` matching (`greenhouse-filter.ts`, `prefilter.ts`)

- Compile `titleIncludeKeywords` using the existing `normalizeKeywords` + `hasTokenMatch` token-boundary matcher (no `RegExp`, zero ReDoS risk).
- When `titleInclude.length > 0`:
  - In `greenhouse-filter.ts`: if `typeof record.title === 'string'` and `!hasTokenMatch(normalizeForTokenMatch(record.title), compiled.titleInclude)` → exclude (`false`).
  - In `prefilter.ts`: if `!hasTokenMatch(normalizedTitle, titleIncludes)` → exclude (`false`).
- Order of checks: `titleExclude` and `titleInclude` both apply; a job must pass both (excluded if it matches `titleExclude` OR fails `titleInclude`).

### 4. Unified prefilter inheritance & SSRF allowlist (`production-pipeline.ts`)

- **SSRF (`isAllowedGreenhousePath`):**
  - Allow exact `/v1/boards/${token}/departments` **OR** `^/v1/boards/${token}/jobs/[1-9]\d{0,18}$` for configured `token` in `settings.filters.boards`.
  - Reject `/v1/boards/${token}/jobs` (no longer used), unconfigured tokens, non-numeric IDs, path traversal, other hosts, and redirects.
- **Prefilter inheritance into Greenhouse index:**
  - After `resolvePermittedSources` validates both `workerConfig.prefilter` and `sources.greenhouse.settings.filters` individually, merge `workerConfig.prefilter` (`titleIncludeKeywords`, `titleExcludeKeywords`, `locationIncludeKeywords`) into Greenhouse's effective `settings.filters` as a deduplicated union before calling `runSourceIngestion`.
  - Because each individual list is already Zod-validated (`max(64)` / `max(100)`), merging after schema validation guarantees bounded in-memory size (`<= 128` / `<= 200`) without risking a surprise runtime Zod error when both lists are near their individual caps.

### 5. Phase 2.1 traceability & complexity decisions

| PRD Criterion | Verification Evidence                                                                                                                                                                                                          |
| :------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AC-7`        | `packages/core/src/worker-config.test.ts`, `packages/core/src/ingestion/source-settings.test.ts`                                                                                                                               |
| `AC-8`        | `apps/worker/src/ingestion/sources/greenhouse-feed.test.ts` (`/departments` decoding, multi-department merge, `"No Department"` fail-open, `titleIncludeKeywords` + `departmentIncludeKeywords` filtering before detail fetch) |
| `AC-9`        | `apps/worker/src/screening/prefilter.test.ts`, `apps/worker/src/production-pipeline.test.ts` (merged `prefilter` into Greenhouse index, tightened SSRF allowlist)                                                              |
| `AC-10`       | `pnpm check`, `pnpm build`, docs sync (`docs/architecture.md`, `docs/local-development.md`, `docs/roadmap.md`)                                                                                                                 |

- **Complexity decision:** Merge `workerConfig.prefilter` into Greenhouse's effective `settings.filters` in `production-pipeline.ts` rather than introducing a second filter parameter across `run-feed.ts` and `config.ts`. Keeps `jobicy` and `himalayas` completely untouched.
