# Issue #45 Test Engineer handoff

## Approved scope and Git references

- The owner authorized Session 1 against the published Issue body with SHA-256
  `aa089389e297132c0f57bac1f27c56c59d72d1e6592932ed52f9cefa810cb749`. The retrieved body
  matched that digest and passed the Issue contract validator. [Issue #45](https://github.com/strakhovdenya/job-scout/issues/45)
- Base `main` at `242011943e273571c148f4fc1010bcff477dba04`. The base includes the singleton
  foundation and approved revision 8 design. [PR #42](https://github.com/strakhovdenya/job-scout/pull/42)
  · [PR #44](https://github.com/strakhovdenya/job-scout/pull/44)
- Candidate branch `feat/45-gemini-decision-2-ranking`. Candidate test commit
  `5b5ff2abc3780a1f20f959fd7bf6c544c318dbdf`. This includes the declaration-only correction
  detected by the first full build before publication.
- Status is **candidate for owner freeze review**. The protected artifacts below are the
  proposed baseline. The owner reviews them against the approved Issue before starting a
  fresh implementation conversation. [Frozen baseline procedure](test-baseline.md)

## Protected files

The candidate adds only these tests and synthetic fixtures. Public boundary probes use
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
| AC-2      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `sends the exact Decisions oracle through a one-use durable permit`  | Listener records physical POST headers and exact bytes while the real repository shows the reservation and authorization. Bounds, TLS trust and redirect cases use the same path. The companion stale/duplicate permit and forged witness test reached the missing `runRankingDecisionsAttemptV1` export. The Firestore-backed Worker scenario awaits hosted execution.                                           |
| AC-3      | `packages/agent/src/ranking-decisions.test.ts` · `separates strict answers raw score refusal and usage`                                  | Five answer domains, legend, numeric tolerance, zero/fractional priority, exact choice or abstention, malformed and ambiguous JSON, foreign binding, refusals and metering independence. All 25 cases reached the missing `decodeRankingDecisionsResponseV1` export.                                                                                                                                              |
| AC-4      | `packages/firestore/src/screening/ranking-decisions.integration.test.ts` · `charges Gemini attempts against verified scope and usage`    | Exact reservation of 8,033 input units and zero generation, two request windows, scope and generation binding, invalid answer with reliable usage, missing and contradictory usage, overrun and closed allowance. Disposable Firestore reached `registerWork` and returned `refused / invalid_work` for Gemini.                                                                                                   |
| AC-5      | `packages/firestore/src/screening/ranking-decisions.integration.test.ts` · `reconstructs the exact request within durable record limits` | Index exemption, escaped input boundary, four terminal participation slots, exact reconstruction, corrupted or missing input and compact attempt/proof budgets. Local verification reached `registerWork` and returned `refused / invalid_work` after the fixture's byte and index checks.                                                                                                                        |
| AC-6      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `reuses only confirmed compatible Gemini work across interruption`   | Physical overlap barrier, exact lost-acknowledgement recovery, replay/restart, changed profile and applicability, historical GPT-OSS row, interrupted delivery, unconfirmed settlement and known store loss. Evaluation-role cases await hosted execution.                                                                                                                                                        |
| AC-7      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `bounds Gemini retry and defers outside verified eligibility`        | Two separately charged transient attempts, persisted response and restart evidence, trusted 429 cooldown, invalid reply, refusal and untrusted retry timing. Evaluation-role case awaits hosted execution.                                                                                                                                                                                                        |
| AC-8      | `apps/worker/src/screening/ranking-decisions.test.ts` · `separates Gemini execution admission from independent scoring`                  | Capability/manifest gates, catalog and profile mismatches in the integrated CLI fixture, unrounded score thresholds, duplicate and foreign evidence, first/final metrics, denominators, inconclusive completion, and independent critical factual review. The admitted case reached zero target-verification calls on main. Three unit cases also reached the missing `scoreRankingDecisionsEvaluationV1` export. |
| TR-1      | `apps/worker/src/screening/ranking-decisions.integration.test.ts` · `runs the Gemini source and emitted CLI with zero external effects`  | Source and emitted processes share one controlled manifest, listener and disposable evaluation store. The scenario expects an attributable rank and one combined POST, with the emitted call reusing the result. Evaluation-role case awaits hosted execution.                                                                                                                                                    |

### Commands and results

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
Port 8082 was excluded from local test commands. The existing hosted workflow uses
`pull_request` and pushes to `main`, so a candidate branch push has no hosted
evaluation-role run. The seven cases in that lane, including TR-1, have no observed RED
or GREEN evidence. [Hosted CI configuration](../.github/workflows/ci.yml)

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

Review the candidate names and shapes for the new package-root preparation/decoder exports
and scorer, the manifest's route and meter binding, and the schema-versioned synthetic
catalog filename. The plan pins the behavioral and versioned wire contracts. The tests
choose concrete public boundary names where the Issue leaves the TypeScript signatures open.

The candidate descends from the exact approved main revision. All eleven listed files
match across the candidate commit, index and unfiltered checkout. The base-to-candidate diff
contains only additions under approved paths. The local Issue #43 ref resolves to
`a24f0cda2621f5e7b2386193a476fec6d8dbbab1`. The disposable 8080 service was stopped after
the checks. All test execution used offline synthetic fixtures.
