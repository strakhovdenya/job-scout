# Test Engineer handoff — Issue #75

## Approved scope and Git references

- Issue: [#75](https://github.com/strakhovdenya/job-scout/issues/75) (`fix(worker): compute workerRuns.verdictCounts from model verdict instead of 80/40 score thresholds`), approved scope from owner prompt in this session.
- Base branch: `main` at `255b0b354a11065d443738a8b13d9813fe624b82`.
- Task branch: `fix/75-worker-verdict-counts`.
- Frozen test baseline commit SHA: `d63b8ee9d915b98e1c542dd207aa23d358c00240` (`test(worker): define model-verdict workerRuns.verdictCounts baseline`).
- No production code was added or modified in this session.

## Protected files

- `apps/worker/src/production-pipeline.test.ts`

No nonfunctional contract scaffolding was added. Existing test files (`apps/worker/src/worker.test.ts`, `apps/worker/src/screening/direct-ranking.test.ts`) were left unmodified.

## Acceptance criteria and RED evidence

| Criterion                                                                   | Protected test file and exact test name                                                                                    | Command                                                                | Expected RED                                                                                                          | Observed result and reason                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority: 68.4` with model verdict `apply` counts as `apply` (not `maybe`) | `apps/worker/src/production-pipeline.test.ts` — `counts priority 68.4 with model verdict apply as apply (not maybe)`       | `pnpm.cmd exec vitest run apps/worker/src/production-pipeline.test.ts` | Behavioral RED: `verdictCounts` equals `{ apply: 0, maybe: 1, skip: 0 }` instead of `{ apply: 1, maybe: 0, skip: 0 }` | Behavioral RED reproduced: `AssertionError: expected { apply: +0, maybe: 1, skip: +0 } to deeply equal { apply: 1, maybe: +0, skip: +0 }` (68.4 falls in `>= 40` bucket).                                                                                                                                                                     |
| `priority: 58.0` with model verdict `skip` counts as `skip` (not `maybe`)   | `apps/worker/src/production-pipeline.test.ts` — `counts priority 58.0 with model verdict skip as skip (not maybe)`         | `pnpm.cmd exec vitest run apps/worker/src/production-pipeline.test.ts` | Behavioral RED: `verdictCounts` equals `{ apply: 0, maybe: 1, skip: 0 }` instead of `{ apply: 0, maybe: 0, skip: 1 }` | Behavioral RED reproduced: `AssertionError: expected { apply: +0, maybe: 1, skip: +0 } to deeply equal { apply: +0, maybe: +0, skip: 1 }` (58.0 falls in `>= 40` bucket).                                                                                                                                                                     |
| Reused entries preserve their stored model verdict in `verdictCounts`       | `apps/worker/src/production-pipeline.test.ts` — `preserves stored model verdicts in verdictCounts when entries are reused` | `pnpm.cmd exec vitest run apps/worker/src/production-pipeline.test.ts` | Behavioral RED: `verdictCounts` equals `{ apply: 0, maybe: 3, skip: 0 }` instead of `{ apply: 1, maybe: 1, skip: 1 }` | Behavioral RED reproduced on `firstRun.summary.verdictCounts`: `AssertionError: expected { apply: +0, maybe: 3, skip: +0 } to deeply equal { apply: 1, maybe: 1, skip: 1 }`. Once `firstRun` passes, `replayRun` asserts `rankedCount: 0`, `reusedCount: 3`, `getRequestCount() === 3`, and `verdictCounts: { apply: 1, maybe: 1, skip: 1 }`. |

### Unrelated regression checks

| Command                                                                                                    | Result                       |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `pnpm.cmd exec vitest run apps/worker/src/worker.test.ts apps/worker/src/screening/direct-ranking.test.ts` | PASS (2 test files, 7 tests) |
| `pnpm.cmd --filter @job-scout/worker typecheck`                                                            | PASS (exit code 0)           |
| `pnpm.cmd exec prettier --check apps/worker/src/production-pipeline.test.ts`                               | PASS (Prettier compliant)    |
| `pnpm.cmd exec eslint apps/worker/src/production-pipeline.test.ts`                                         | PASS (0 errors, 0 warnings)  |

All three failures in `production-pipeline.test.ts` are pure behavioral RED against the existing `priority >= 80` / `priority >= 40` logic in `apps/worker/src/production-pipeline.ts` — no import, type, or missing-contract errors.

## Pre-freeze craftsmanship review

Guidance applied: `test-engineer`, `clean-code-ts-react`, `code-simplifier`, `typescript-engineering`.

- **Contract boundary (no implementation coupling):** Tests execute the public `runWorker` entrypoint with an in-memory `DirectRankStore` and a loopback HTTPS mock decisions server (`withMockDecisionsServer`). They do not import or assert on an assumed internal `verdict` property name in `DirectRankingResult['ranked']`.
- **Determinism and offline safety:** Uses injected `now`/`utcNow`/`wait`/`createRunId`, `JOBSCOUT_MAX_CONCURRENCY: '1'`, order-independent `VERDICT_MARKER_*` request dispatch, and synthetic TLS credentials from the existing ranking-decisions test fixture. Zero external network or live AI calls.
- **Dynamic evidence distribution:** `buildDecisionsReply` builds valid `p1-priority-b`, `p1-technical`, `p1-eligibility`, `p1-reason`, and `p1-evidence` distributions directly from the request JSON's `criteria` keys so every synthetic reply satisfies the real verifier (`readObservation`) in `@job-scout/agent`.
- **Scenario clarity and minimality:** Three focused scenarios directly match the three bullets in Issue #75. No existing test files were touched and no shared helpers were generalized across unrelated test suites.
- **Known limitation:** In the replay test, `firstRun.summary.verdictCounts` fails before reaching `replayRun.summary.verdictCounts` under unfixed code. Using the real `firstRun` to populate the store guarantees authentic `DirectRankRecord` entries without hand-crafting storage internals.

## Owner review and readiness

- Ready for owner handoff review and a fresh `implementation-engineer` session on branch `fix/75-worker-verdict-counts`.
- Expected minimal implementation scope (from Issue #75):
  1. `apps/worker/src/screening/direct-ranking.ts` — include the model verdict (`'apply' | 'maybe' | 'skip'`) in `DirectRankingResult['ranked']` entries on both reused and newly ranked paths.
  2. `apps/worker/src/production-pipeline.ts` — update `countVerdicts()` to tally the model verdict instead of `priority >= 80` / `priority >= 40`.
- Protected baseline commit to preserve: `d63b8ee9d915b98e1c542dd207aa23d358c00240`.
