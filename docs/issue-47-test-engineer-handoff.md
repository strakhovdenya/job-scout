# Issue #47 Test Engineer handoff

## Approved scope and Git references

- The owner authorized Session 1 against the published body of [Issue #47](https://github.com/strakhovdenya/job-scout/issues/47).
  Its UTF-8 SHA-256 is `e72e9b2601700925667133cc4db546d60745d452c82a11341ea4032338fa16ff`.
  The retrieved body matched and passed `pnpm.cmd lint:issue`.
- The base is `main` at `2bc2278d2d15dc1a730d9c8a276cb6206c24e862`. It includes #9
  ingestion storage and #45 Gemini ranking. The PRD and plan files match the Issue's pinned
  revision 8. [#9 merge](https://github.com/strakhovdenya/job-scout/pull/21) ·
  [#45 merge](https://github.com/strakhovdenya/job-scout/pull/46) ·
  [PRD](m3-early-ranking-prd.md) · [Technical plan](m3-early-ranking-technical-plan.md)
- Branch `feat/47-offline-source-ranking`. Candidate test commit
  `929a1b88ca33c472828f4b8c162ac489ba7684af` supersedes
  `f8d7aa814ad91f40a9f4513f2d96cfcc80b3d705` after the owner authorized the AC-6
  review correction. This handoff is a separate commit. The corrected candidate
  awaits final freeze approval. [Frozen baseline procedure](test-baseline.md)

## Protected files

These are the proposed protected files and their Git blobs at the candidate commit.

| Path                                                                          | Git blob                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------ |
| `apps/worker/src/screening/source-ranking.test.ts`                            | `39c4583b06cb6ae0bfdbc0ce3f87b2b9dd1786e7` |
| `apps/worker/src/screening/source-ranking.integration.test.ts`                | `b76e984f347182e6abc34191658ed4cb0ebed176` |
| `apps/worker/src/screening/test-fixtures/source-ranking/records.ts`           | `76c9d5a9275bf98d3759b7016e53f439fcec99fb` |
| `apps/worker/src/screening/test-fixtures/source-ranking/emulator.ts`          | `593355fb86bf02063e352d0d1d69ce127dd4c0d9` |
| `packages/firestore/src/screening/source-ranking.integration.test.ts`         | `270e6ac99a562872956fdd4574ed608646e40f30` |
| `packages/firestore/src/screening/test-fixtures/source-ranking/repository.ts` | `1d6c37ee0a22f228ec71469e6609dc823938fe5e` |

The four scaffold paths are `apps/worker/src/screening/source-ranking.ts`,
`packages/firestore/src/screening/source-ranking.ts`,
`packages/firestore/src/screening/contracts.ts` and `packages/firestore/src/index.ts`.
They contain declarations, exports and the two throw-only entry points permitted by #47.
The branch diff preserves all historical test files. The #45 protected list matches its
approved replacement baseline `d64de5599352dbb1a7aa5d8deca492475eddbb6c`. The two
`ranking-decisions-review` supplementary tests match merged main. The paused #43 branch
still resolves to `a24f0cd`. The owner's untracked Issue draft stayed outside the commits.
[Issue #45 baseline and correction](issue-45-test-engineer-handoff.md)

## Acceptance criteria and RED evidence

The test paths below use `apps/worker/src/screening/` for Worker and
`packages/firestore/src/screening/` for Firestore.

| Criteria   | Test and path                                                                                                                                                                                                                                          | Coverage and observed RED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1       | Worker `source-ranking.test.ts`, “continues bounded retained work without losing eligible vacancies”                                                                                                                                                   | Three retained members in a two-item slice. Zero storage and a reached work cutoff preserve the remaining slice for a later invocation. The test stops at the Worker throw-only entry point.                                                                                                                                                                                                                                                                                                                                                            |
| AC-2       | Worker `source-ranking.test.ts`, “gates retained work on applied fresh authority”                                                                                                                                                                      | Tests unchecked, pending, recovery-held, foreign, future-at-receipt and unavailable status, plus both sides of the 24-hour provider-time boundary. A later receipt for the equal replay cannot extend it. Feed-deferred fresh work has an explicit unranked disposition. The test stops at the Worker throw-only entry point.                                                                                                                                                                                                                           |
| AC-3, TR-1 | Worker `source-ranking.integration.test.ts`, “reuses a settled source rank and preserves its generating witness on rebind”                                                                                                                             | A real HTTPS start holds the first rank while a competing invocation runs. A new repository reaches the tail of the retained set. The test compares durable ordinals, attempt count, physical starts and allowance, then edits the application destination through #9 and compares independent applicability, the original attempts, input, span map and reconstructed POST under closed request allowance. It also checks invalidation for a different profile and suppression at source expiry and purge. RED stops at the source-repository factory. |
| AC-4, TR-3 | Firestore `source-ranking.integration.test.ts`, “defers an incompatible successor until predecessor retirement is verified”. Worker `source-ranking.integration.test.ts`, “keeps an over-bound permitted vacancy displayable without reserving”.       | The bound fixture fills four slots through real Decisions transitions, checks terminal row size, revises the effective input, challenges stale provenance, and tries a third analysis while predecessor retirement is interrupted. Other-member and changed-profile assertions check incompatible reuse. The Worker case requires the full source description to remain available with an explicit size deferral and no reservation. Both reach the source-repository factory after the Core projection checks.                                         |
| AC-5, TR-2 | Firestore `source-ranking.integration.test.ts`, “fences source changes across authorization and settlement”. Worker `source-ranking.integration.test.ts`, “fences physical source dispatch and visibility on durable authority loss” for both timings. | The existing repository **confirmed** registration under a durable recovery-required marker where the test requires refusal. The remaining assertions cover stale reserve, authorize and confirm, a settled debit after source loss, exact replay, lost acknowledgement and unproven readback. The Worker cases change authority immediately before the repository authorization call or while the HTTPS reply is held, and stop at the source-repository factory on RED.                                                                               |
| AC-6       | Worker `source-ranking.integration.test.ts`, “resumes a due retry and fences it after source or allowance loss” for current authority, source loss and exhausted allowance.                                                                            | The first attributable 429 carries a 60-second cooldown. A later logical command reaches a cutoff before that time. The due restart must retain the first debit and journal row and either make one separate reservation under a new logical command or stop for the changed authority or allowance. All three cases reach the source-repository factory.                                                                                                                                                                                               |
| AC-7, TR-4 | Firestore `source-ranking.integration.test.ts`, “resumes derivative erasure after source removal without releasing liability”.                                                                                                                         | Two settled work slots carry real excerpt references and operation proofs. A feed replay moves the ingestion deletion date while source-ranking retention still reaches its original 72-hour cutoff. After row removal the test blocks a specific derivative mutation, reopens the repository and verifies exact work, attempt and proof keys, surviving links, preserved liability, unrelated records and stale-writer refusal. RED stops at the source-repository factory.                                                                            |

## AC-6 review correction

The merged #45 policy permits an attributable HTTP 429 retry only in a subsequent
logical command after the applicable cooldown. The early invocation still observes
zero additional POSTs. The due invocation uses `source-retry-due-command`, distinct
from the original and the early command, and the participation assertion preserves
the original ordinal and expects ordinal two under the due command. All three
authority scenarios and quota assertions are preserved. The sole changed protected
blob moved from `4f04a7eb9ad45c3665099c522e8f56a828b840e8` to
`b76e984f347182e6abc34191658ed4cb0ebed176`.

| Focused command on the corrected candidate                                                                                                                     | Result                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd exec prettier --check apps/worker/src/screening/source-ranking.integration.test.ts`                                                                  | Passed.                                                                                                                                                                                                                           |
| `pnpm.cmd exec eslint --max-warnings=0 apps/worker/src/screening/source-ranking.integration.test.ts`                                                           | Passed.                                                                                                                                                                                                                           |
| `pnpm.cmd --filter @job-scout/worker run typecheck`                                                                                                            | Passed.                                                                                                                                                                                                                           |
| `pnpm.cmd test:integration apps/worker/src/screening/source-ranking.integration.test.ts -t 'resumes a due retry and fences it after source or allowance loss'` | All three selected cases reached the existing Firestore source-ranking scaffold on disposable port 8080. Four unrelated cases were excluded by the filter. The corrected participation assertion remains beyond the RED boundary. |

## Verification of the preceding candidate

Windows, Node `24.22.3`, pnpm `12.23.0`. Integration used a disposable
`demo-job-scout-test` Firestore Emulator on `127.0.0.1:8080` and the existing synthetic
loopback TLS listener. The #45 regression command selected its fixture-only test by name.

| Command                                                                                                                                                      | Result                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd lint:issue <published-body-temp-file>`                                                                                                             | Passed after matching the Issue digest.                                                                                                         |
| `pnpm.cmd exec vitest run --project unit apps/worker/src/screening/source-ranking.test.ts`                                                                   | Two expected missing-Worker-contract RED failures.                                                                                              |
| `pnpm.cmd test:integration apps/worker/src/screening/source-ranking.integration.test.ts packages/firestore/src/screening/source-ranking.integration.test.ts` | Ten expected failures. One reached behavioral RED in existing `registerWork`. Nine reached the Firestore scaffold after isolated fixture setup. |
| `pnpm.cmd test:integration packages/firestore --exclude '**/b2-quota-authorization.integration.test.ts' --exclude '**/source-ranking.integration.test.ts'`   | 73 passed in nine files, including #9 and the #45 repository baseline.                                                                          |
| `pnpm.cmd test:integration apps/worker/src/screening/ranking-decisions.integration.test.ts -t 'permits one real Gemini POST'`                                | One passed. Seven evaluation-role cases excluded by the name filter.                                                                            |
| `$env:JOBSCOUT_PROVIDER_MODE='offline'; pnpm.cmd build`                                                                                                      | Passed for all five build targets.                                                                                                              |
| `git diff --check` and literal-path baseline comparison                                                                                                      | Passed.                                                                                                                                         |

`$env:VITEST_MAX_WORKERS='2'; pnpm.cmd check` passed formatting, ESLint, architecture, skills
and workspace typecheck. The unit step reported **714 passed**, one historical skip and
the two expected Worker scaffold failures across 74 files.

The earlier validation runs caught an invalid fixture policy override, an undeclared
fixture dependency, and a test helper type mismatch. The fixture now preserves the #9
policy codec, uses existing Core validation and types the helper against the exported
Decisions proof. The final implementation's source behavior, storage counts and document
footprints beyond the reached RED boundaries remain unverified. No hosted PR was needed
for Session 1. Container smoke and the full hosted job matrix belong to the implementation
candidate.

## Bounded envelope and fixture footprint

- The approved fixture policy is 300 retained records and at most 72 elapsed hours from
  first admission, bounded by earlier expiry, `deleteAt`, withdrawal, purge and permission.
  The tests use small slices, three retained records for continuation, and two analysis
  slots with at most four participations per identity.
- The planned command envelope is 25,000 reads, 6,000 writes and 3,000 deletes. The existing
  Decisions ledger reserves 128 reads and 16 writes for finalization within the read/write
  limits. Selection, source rechecks and cleanup must fit the remaining work budget,
  including recovery. The focused integration commands pass 2,000 reads, 500 writes and
  100 deletes. The Worker unit scenario also tests zero remaining storage and the protected
  five-second close boundary. Ownership remains 480 seconds and the command cap 420 seconds.
  Session 2 needs measured counts against the implemented bounded traversal and cleanup.
- A serialization probe using the fixture profile and #9 observation measured **39,694
  bytes** for the near-bound ingested row, **40,793 bytes** for its encoded input field
  contribution and **63,416 bytes** for the reconstructed Decisions POST. The over-bound
  ingested row is **40,294 bytes** and Core returns `projection_too_large`. The downstream
  assertions enforce the 40,960-byte input, 10,240-byte metadata, 51,200-byte work,
  4,096-byte attempt and 1,024-byte proof caps.

## Pre-freeze craftsmanship review

- The Worker owns continuation, physical starts and restart evidence. Firestore tests own
  authority transitions, exact durable proof readback, storage limits and key erasure.
  The two Worker loss timings add physical HTTP evidence to the repository transition
  checks. The retry cases share a single reachable 429 setup and vary only the authority
  required at resume. The three compact transient settlements on the near-bound fixture
  exercise terminal source metadata at four participations using the #45 contract.
- Both integration fixtures admit synthetic observations through #9 and validate the
  persisted vacancy before handing it to ranking. The stored #9 policy retains its
  required `ai: blocked` marker. The proposed controlled fixture authority explicitly
  carries `controlled_offline` permission bound to the exact retained member.
  The application destination edit creates a genuine new revision outside the model
  projection. The #45 listener, synthetic response, profile and Decisions witness are
  reused. Wire, decoder, quota arithmetic and scoring tables remain with #45.
- The overlap uses a listener barrier. The source change at authorization uses a one-shot
  scenario callback before the real repository method. Settlement uses #9's existing
  transaction-fault seam. Retirement and cleanup interrupt one mutation by exact
  document path, then use an independent verifier. Fixture-side document enumeration
  verifies erasure in the disposable database. Application cleanup must use bounded
  discovery and exact keys.
- The bounded unit double exposes raw records and authority, with a closed allowance
  and a credential effect that fails if invoked. The two integration fixture modules
  keep setup with their owning workspace and use package exports across the boundary.
  This avoids a shared test package or a production fixture loader.

The owner reviews the candidate before freeze. A fresh implementation session is required
after approval.
