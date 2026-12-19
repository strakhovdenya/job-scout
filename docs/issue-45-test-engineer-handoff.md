# Issue #45 Test Engineer handoff

## Approved scope and Git references

- The owner authorized Session 1 against the published Issue body with SHA-256
  `aa089389e297132c0f57bac1f27c56c59d72d1e6592932ed52f9cefa810cb749`. The retrieved body
  matched that digest and passed the Issue contract validator. [Issue #45](https://github.com/strakhovdenya/job-scout/issues/45)
- Base `main` at `242011943e273571c148f4fc1010bcff477dba04`. The base includes the singleton
  foundation and approved revision 8 design. [PR #42](https://github.com/strakhovdenya/job-scout/pull/42)
  · [PR #44](https://github.com/strakhovdenya/job-scout/pull/44)
- Candidate branch `feat/45-gemini-decision-2-ranking`. Candidate test commit
  `bca85300a0ba02c51177847a84b6ff305cd5aeab`. The owner authorized four pre-freeze corrections
  to the reviewed candidate `5b5ff2abc3780a1f20f959fd7bf6c544c318dbdf` after the handoff-only
  commit `de657aa39c1c808f008dfff95d41f50f748d6cd0`. Use the same
  [draft PR #46](https://github.com/strakhovdenya/job-scout/pull/46) for implementation and final review.
- Status is **candidate for owner freeze review**. The protected artifacts below are the
  proposed baseline. The owner reviews them against the approved Issue before starting a
  fresh implementation conversation. [Frozen baseline procedure](test-baseline.md)

## Protected files

The protected inventory contains these tests and synthetic fixtures. Public boundary probes use
the current package roots and named repository operations. Missing exports can therefore
surface as named RED failures without production scaffolding.

- `apps/worker/src/screening/ranking-decisions.integration.test.ts`
- `apps/worker/src/screening/ranking-decisions.test.ts`
- `apps/worker/src/screening/test-fixtures/ranking-decisions/campaign.ts`
- `apps/worker/src/screening/test-fixtures/ranking-decisions/evaluation.ts`
- `apps/worker/src/screening/test-fixtures/ranking-decisions/https.ts`
- `apps/worker/src/screening/test-fixtures/ranking-decisions/synthetic-tls.json`
- `packages/agent/src/ranking-decisions.test.ts`
- `packages/agent/src/test-fixtures/ranking-decisions/response.json`
- `packages/core/src/ranking-decisions.test.ts`
- `packages/core/src/test-fixtures/ranking-decisions/request.json`
- `packages/firestore/src/screening/ranking-decisions.integration.test.ts`

## Acceptance criteria and RED evidence

| Criterion | Approved test path and exact name                                                                                                        | Candidate coverage and observed result                                                                                                                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | `packages/core/src/ranking-decisions.test.ts` · `projects one safe vacancy and binds its excerpt choices`                                | Exact minimized input, retained unknowns and material wording, local contact and application fields, UTF-16 spans across paragraphs, and zero/one/254/255 and lossy-input cases. Seven tests reached the missing `prepareRankingDecisionsInputV1` export.                                                                                                                                                         |
| AC-2      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `sends the exact Decisions oracle through a one-use durable permit`  | Listener records physical POST headers and exact bytes while the real repository shows the reservation and authorization. Bounds, TLS trust and redirect cases use the same path. The companion stale/duplicate permit and forged witness test reached the missing `runRankingDecisionsAttemptV1` export. The hosted Worker case stopped at Gemini admission.                                                     |
| AC-3      | `packages/agent/src/ranking-decisions.test.ts` · `separates strict answers raw score refusal and usage`                                  | Five answer domains, legend, numeric tolerance, zero/fractional priority, exact choice or abstention, malformed and ambiguous JSON, foreign binding, refusals and metering independence. All 25 cases reached the missing `decodeRankingDecisionsResponseV1` export.                                                                                                                                              |
| AC-4      | `packages/firestore/src/screening/ranking-decisions.integration.test.ts` · `charges Gemini attempts against verified scope and usage`    | Exact reservation of 8,033 input units and zero generation, two request windows, scope and generation binding, invalid answer with reliable usage, missing and contradictory usage, overrun and closed allowance. Disposable Firestore reached `registerWork` and returned `refused / invalid_work` for Gemini.                                                                                                   |
| AC-5      | `packages/firestore/src/screening/ranking-decisions.integration.test.ts` · `reconstructs the exact request within durable record limits` | Index exemption, escaped input boundary, four terminal participation slots, exact reconstruction, corrupted or missing input and compact attempt/proof budgets. Local verification reached `registerWork` and returned `refused / invalid_work` after the fixture's byte and index checks.                                                                                                                        |
| AC-6      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `reuses only confirmed compatible Gemini work across interruption`   | Physical overlap barrier, exact lost-acknowledgement recovery, replay/restart, changed profile and applicability, historical GPT-OSS row, interrupted delivery, unconfirmed settlement and known store loss. The hosted cases stopped at Gemini admission.                                                                                                                                                        |
| AC-7      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `bounds Gemini retry and defers outside verified eligibility`        | Two separately charged transient attempts, persisted response and restart evidence, trusted 429 cooldown, invalid reply, refusal and untrusted retry timing. See the hosted results below.                                                                                                                                                                                                                        |
| AC-8      | `apps/worker/src/screening/ranking-decisions.test.ts` · `separates Gemini execution admission from independent scoring`                  | Capability/manifest gates, catalog and profile mismatches in the integrated CLI fixture, unrounded score thresholds, duplicate and foreign evidence, first/final metrics, denominators, inconclusive completion, and independent critical factual review. The admitted case reached zero target-verification calls on main. Three unit cases also reached the missing `scoreRankingDecisionsEvaluationV1` export. |
| TR-1      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `runs the Gemini source and emitted CLI with zero external effects`  | Source and emitted processes share one controlled manifest, listener and disposable evaluation store. The scenario expects an attributable rank and one combined POST, with the emitted call reusing the result. Evaluation-role case awaits hosted execution.                                                                                                                                                    |

### Original candidate commands and results

Runs used Node `24.22.3` and pnpm `12.23.0` on Windows. The commands below use the Windows
pnpm launcher.

| Command                                                                                                                                                                            | Actual result                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd lint:issue <published-body-temp-file>`                                                                                                                                   | Passed on the body retrieved from GitHub after matching the owner-supplied digest.                                                                                                                                                                                                                    |
| `$env:VITEST_MAX_WORKERS = '2'; pnpm.cmd check`                                                                                                                                    | Format, ESLint, architecture, skills and typecheck passed. Unit result is expected RED with 35 candidate failures, 677 historical passes and one historical skip across 72 files. The first unthrottled historical run hit three Windows timeout failures. All three passed under the bounded runner. |
| `pnpm.cmd exec vitest run --project integration packages/firestore/src/screening/ranking-decisions.integration.test.ts`                                                            | Two expected Gemini registration failures on disposable port 8080, with `invalid_work` in both cases.                                                                                                                                                                                                 |
| `pnpm.cmd exec vitest run --project integration apps/worker/src/screening/ranking-decisions.integration.test.ts -t 'permits one real Gemini POST'`                                 | One expected missing Agent contract failure. Seven evaluation-role cases excluded by the name filter.                                                                                                                                                                                                 |
| `pnpm.cmd exec vitest run --project integration packages/firestore --exclude '**/b2-quota-authorization.integration.test.ts' --exclude '**/ranking-decisions.integration.test.ts'` | Eight historical files and 71 tests passed against disposable port 8080.                                                                                                                                                                                                                              |
| `$env:JOBSCOUT_PROVIDER_MODE = 'offline'; pnpm.cmd build`                                                                                                                          | Passed after making the test fixture's inferred declaration type portable. The isolated `pnpm.cmd --filter @job-scout/worker run build` also passed.                                                                                                                                                  |
| Independent request and TLS fixture smoke                                                                                                                                          | The normative 3,154-byte input and 7,271-byte POST matched both published SHA-256 digests. One loopback POST completed with the pinned SNI and test CA. The alternate CA reached zero HTTP handlers.                                                                                                  |

The 35 unit failures and the direct adapter failure are missing-contract RED. The two
Firestore failures and the Worker admission assertion reach existing public behavior.

### Pre-freeze corrections and focused checks

- AC-4 advances the fake clock by 1,000 ms between reservations and again before probing
  the overrun closure. The final assertion requires positive residual headroom and the
  existing `quota_exhausted` refusal.
- AC-5 fills the first three slots with HTTP 503 receipts carrying unproven completion,
  absent usage, and no observation. The fourth response supplies a valid rank. This keeps
  all four storage slots and reconstruction checks under the existing retry rules. A
  focused probe parsed the 503 receipt with the existing schema and verified its transient
  retry classification.
- AC-7 timestamps the trusted 429 in the loopback HTTP handler, after any allowance pacing.
- AC-8 adds one `skip` reference with priority 80 to the existing scoring fixture.
  Final false-low stays 1/5 over reviewable references while completeness becomes 4/6 over
  the cohort and high-priority precision becomes 1/2.

The four corrections change three protected test files. All eight other protected blobs
match the reviewed candidate. The earlier full checks above are historical evidence.

| Focused command on the corrected candidate                                                                                                                                                             | Actual result                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cmd exec vitest run --project unit --maxWorkers 2 apps/worker/src/screening/ranking-decisions.test.ts apps/worker/src/screening/ranking.test.ts`                                                 | Two historical scoring tests passed. Three Gemini tests failed at the missing scorer. The admission case also observed zero target-verification calls for the valid manifest. |
| `pnpm.cmd exec vitest run --project integration packages/firestore/src/screening/ranking-decisions.integration.test.ts`                                                                                | Both cases reached `registerWork` and got `refused / invalid_work` on disposable port 8080. The pacing and retry assertions are after that RED boundary.                      |
| Focused Prettier and ESLint checks on the three changed files, `pnpm.cmd --filter @job-scout/worker --filter @job-scout/firestore run typecheck`, `pnpm.cmd lint:architecture`, and `git diff --check` | Passed.                                                                                                                                                                       |

### Hosted evaluation-role results

The existing integration job was triggered by [draft PR #46](https://github.com/strakhovdenya/job-scout/pull/46).
Port 8082 stayed outside local test commands. The Linux integration job on the corrected
candidate completed with **132 passed and 10 expected RED failures** across 20 files.
The host started and stopped its disposable Emulator successfully. All seven evaluation-role
cases reached their assertion boundaries. [Hosted integration job](https://github.com/strakhovdenya/job-scout/actions/runs/50502728629/job/155829436826)

| Hosted boundary                                                         | Observed result                                                                                                                                                                               |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-2 exact POST and AC-7 retry                                          | The first Gemini invocation returned `kind: refused` where each test expected an admitted execution trace. The wire and retry assertions are beyond this admission boundary.                  |
| AC-6 compatible overlap, stale interruption, and unconfirmed settlement | Each invocation returned `capability_refused` before reaching its physical-POST barrier.                                                                                                      |
| AC-6 historical GPT-OSS isolation                                       | The historical rank was accepted. The Gemini invocation returned `kind: refused` where the test expected a completed unranked trace.                                                          |
| TR-1 source and emitted CLI                                             | The Worker build and both CLI invocations reached their diagnostic checks. Zod rejected the first positive diagnostic because `schemaVersion`, `observedStarts`, and `accepted` were missing. |
| Remaining three Gemini integration checks                               | The standalone permit case reached the missing `runRankingDecisionsAttemptV1` export. Both repository cases reached `registerWork` and returned `invalid_work`.                               |

These are missing-contract and admission RED boundaries. Emulator setup, the historical
GPT-OSS check inside the isolation case, and the CLI build ran successfully. The hosted
format, lint, architecture, skills and typecheck steps passed. The hosted unit step failed
on the 35 candidate tests, and the container and Terraform jobs passed.
[Hosted CI run](https://github.com/strakhovdenya/job-scout/actions/runs/50502728629)

## Pre-freeze craftsmanship review

- The wire oracle comes from revision 8 sections 3.1.1 and 3.2.1, with the ordered vacancy
  facts and segments from the frozen synthetic example. Ordinary JSON serialization of the
  fixture preserves the published order and keeps the oracle independent of the adapter.
  The expected digests are literal published values. [Approved plan](m3-early-ranking-technical-plan.md#321-normative-synthetic-byte-example)
- The adapter table gives each validation family one owning test boundary. The combined
  scoring fixture exercises the 50 and 75 cutoffs using native fractions, preserves the
  first attributable score, and gives missing or foreign review evidence zero success credit.
  The held-out qualification data is outside the fixtures.
- Repository tests reuse the isolated target guard and public repository. One escaped
  boundary fixture fills all four participation slots so terminal growth is measured with
  persisted records. Rebuild uses the readback input and offsets. The test measures
  Firestore document bytes and stays independent of the map's Firestore encoding.
- The Worker reuses the disposable evaluation Emulator and existing historical ranking
  fixture. The extra listener and its synthetic leaf key are scoped to the Decisions
  hostname because the existing listener's certificate is for Groq. The server counts
  complete request bodies independently of the adapter callback. The acknowledgement
  fault and deterministic barriers exercise concurrent and interrupted effects that a
  scripted result alone would miss.
- The declaration build caught a fixture-only `AbortSignal` inference issue before
  publication. The correction follows the existing evaluation helper's named global type
  pattern. Formatting, lint, typecheck and declaration emission passed. The staged-path and
  credential-pattern scans found only the authorized additions and test-only data.

## Owner review and readiness

### Owner-approved AC-2 correction

During Session 2, the owner explicitly approved replacing frozen baseline
`bca85300a0ba02c51177847a84b6ff305cd5aeab` with
`d64de5599352dbb1a7aa5d8deca492475eddbb6c`. The correction is confined to
`apps/worker/src/screening/ranking-decisions.integration.test.ts` and
`apps/worker/src/screening/test-fixtures/ranking-decisions/https.ts`.
Node 24.22.3 returned `undefined` for `socket.localAddress` after the server socket closed.
The fixture now captures the real address synchronously at request receipt.
AC-2 still requires `127.0.0.1`, with the same headers, SNI, exact bytes and POST-count assertions.

With production changes isolated, the focused one-use integration case returned expected RED
at the missing `runRankingDecisionsAttemptV1` export (one failed, seven excluded by the name
filter). Both historical cases in `apps/worker/src/screening/ranking.test.ts` passed. Prettier
on the two corrected files and `git diff --check` passed. The replacement commit descends
from the original baseline. All eleven replacement blobs matched the index and unfiltered
checkout, and the nine unaffected blobs matched the original baseline. The existing hosted
RED remains the integration baseline.

After restoring the partial adapter, the same focused integration command passed
its selected case. The controlled listener received one physical POST with the
captured loopback address, and the stale permit and forged witness produced zero
additional POSTs.

The owner also approved the two narrow Worker wiring edits in
`apps/worker/src/screening/durable/cli.ts` and
`apps/worker/src/screening/durable/execute.ts` for Gemini to reuse the existing
store verifier and lease lifecycle.

Review the candidate names and shapes for the new package-root preparation/decoder exports
and scorer, the manifest's route and meter binding, and the schema-versioned synthetic
catalog filename. The plan pins the behavioral and versioned wire contracts. The tests
choose concrete public boundary names where the Issue leaves the TypeScript signatures open.

The candidate descends from the exact approved main revision. All eleven listed files
match across the candidate commit, index and unfiltered checkout. The base-to-candidate diff
contains only additions under approved paths. The local Issue #43 ref resolves to
`a24f0cda2621f5e7b2386193a476fec6d8dbbab1`. The disposable 8080 service was stopped after
the checks. All test execution used offline synthetic fixtures.

## Implementation Engineer review

- AC-1 and AC-2 use the approved renderer, Node sentence segmenter and literal ordered
  template. Core reconstructs the same body for both the Agent and Firestore. The Agent
  writes the body only after verified loopback TLS and a current one-use authorization.
- AC-3 keeps answer validation, attributable priority, refusal and metering distinct.
  The bounded JSON scanner detects duplicate escaped keys before conversion. Exact
  request binding and finite probability checks justify the scanner and verifier.
- AC-4 through AC-7 extend the existing fenced singleton repository and quota ledger.
  Gemini's compact work stores the canonical input once. Firestore persists span fields
  as objects because nested arrays are unsupported, and readback restores the exact
  tuples. Contradictory Gemini usage keeps the reserve and any credible excess. A
  credible overrun closes the bound allowance. Reuse and settlement read the original
  journal and proof.
- AC-8 and TR-1 use the existing lease and CLI entry points. Gemini validates its
  catalog, project meter and capability before dispatch. Independent scoring uses
  unrounded priorities and counts missing, duplicate and foreign evidence conservatively.

The GREEN-to-REFACTOR pass shared the existing singleton pacing calculation across both
routes, retaining each provider's concrete dispatch and settlement contracts. It also
restricted Gemini retry timing to one observed header and kept metering evidence from
attributable refusals separate from their structural outcome. Versioned records, exact
request witnesses and the duplicate-key scanner address different failure modes. The
implementation uses the existing collections, build configuration and CI workflow.

The focused unit run passed 37 tests. The standalone synthetic HTTPS case passed,
with seven evaluation-role cases excluded by name. The disposable port 8080 repository
run passed 73 tests in nine files. The hosted integration job owns the evaluation-role
and source/emitted CLI cases. Local Worker bootstrap passed with an explicit synthetic
environment and the disposable Emulator.

The first hosted implementation run passed 141 of 142 integration tests.
The cross-route case reached the shared command budget with the same logical
command ID and different route limits. Gemini now scopes the durable command
key by its version. The owner fence still serializes dispatch across the routes,
and each route preserves its own retry and command budget on replay.
An isolated port 8080 probe reproduced `command_unavailable` against the
historical key and observed a completed, unranked Gemini trace with zero starts
through the new key.
