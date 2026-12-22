# Issue #52 Test Engineer handoff

## Owner-approved replacement baseline

The owner approved a one-line correction to the synthetic Jobicy description in
`apps/worker/src/manual-foreground/fixtures.ts`. The replacement frozen baseline
is `8dd8540e7fe97611464293e5ef3aaa51ad49e4d5`. The original candidate and
handoff remain in branch history. The fixture blob is now
`7e82508e8d5a1e42e75ea96ae57eef4172d3ac45`. Every other protected blob below
retains its recorded hash.

The original feed description produced only `sentence_1`, while the shared
Decisions reply selected `sentence_2`. That invalidated accepted-ranking
assertions under AC-2 and the synthetic advisory path under AC-9. Running the
corrected description through the existing projection, request builder, and
decoder offered `sentence_1`, `sentence_2`, and `insufficient`. The unchanged
reply decoded as `valid` with excerpt `sentence_2` at span `[1, 38, 46]`.
The shared response, decoder, and all test assertions retain their original bytes.

The focused RED command below was rerun on the replacement baseline. It exited
1 with 21 expected scaffold failures and 43 passing dependency regressions
across 12 files. Both disposable Emulator instances were removed. The run did
not use port 8082.

## Approved scope and Git references

- [Published Issue #52](https://github.com/strakhovdenya/job-scout/issues/52) and the owner's continuation request govern this candidate. SHA-256 over the published UTF-8 body, including its trailing newline, matched `d107886090d166493e34c44991ec248494de02d0a223e6ec16c8a60fc4fea124`.
- Verified base `main` is `f46ffeee93dc2d2a6e886bee240e0b278d426b4d`. All four jobs passed on the base push, including checks/build, Emulator integration, container builds and Terraform. [Base CI](https://github.com/strakhovdenya/job-scout/actions/runs/50755442676)
- Task branch `test/52-manual-foreground`. Completed test-design candidate `8dd6d395139875cb55b5d5aad57b8f3257927e4e` supersedes the explicitly partial, unfrozen candidate `ff77950559239154c83ac07525210ba062f709c9`. Both remain in branch history. This handoff is a separate commit. [Prior partial handoff](https://github.com/strakhovdenya/job-scout/blob/39af3797ced0c2784c5aa74abe4dbc2c002a20ee/docs/issue-52-test-engineer-handoff.md)
- Reviewed the [revision 8 PRD](m3-early-ranking-prd.md), [revision 8 plan](m3-early-ranking-technical-plan.md), [revision 6 continuity plan](m3-early-screening-technical-plan.md), [revision 8 ADR amendments](decisions/README.md#early-m3-revision-8) and the baseline handoffs for [#10](issue-10-test-engineer-handoff.md), [#45](issue-45-test-engineer-handoff.md), [#47](issue-47-test-engineer-handoff.md) and [#49](issue-49-test-engineer-handoff.md). The published Issue permits the first owner test without Q.

## Protected files

| Candidate path                                                                | Git blob                                   |
| ----------------------------------------------------------------------------- | ------------------------------------------ |
| `apps/worker/src/manual-foreground/fixtures.ts`                               | `7e653b874ab6e7b939743e3bf0b7f8dbdfcc4af7` |
| `apps/worker/src/manual-foreground/foreground-boundaries.integration.test.ts` | `61fe2c8e517db45c4a2f4750aa9eb029af0b3046` |
| `apps/worker/src/manual-foreground/persistent-fixture.ts`                     | `206c6f8a8bbc4a864c78824bd5faf4a7806f69d1` |
| `apps/worker/src/manual-foreground/private-first-test.integration.test.ts`    | `7eec49beb212e1405a0ff42c76360b865054a69b` |
| `apps/worker/src/manual-foreground/session.integration.test.ts`               | `99b62e638fe8724e5c31e1dd562c18e15685e56c` |
| `apps/worker/src/manual-foreground/session.test.ts`                           | `8a4f0c4c579a2fc867402978ee7d96a088cf93ea` |
| `apps/worker/src/manual-foreground/windows-root.test.ts`                      | `5fb8577ff7e3d5322256443806c66c1cde8d1e49` |

The previous partial `session.integration.test.ts` contained a positive first-test case using the fixture Emulator with a second project name. The completed candidate replaces that case with the dedicated persistent scenario. Earlier merged frozen files retain their exact bytes. The tracked diff from the verified base contains only the Issue #52 directory and this handoff. The four unrelated untracked Early M3 drafts remain outside the diff.

| Authorized scaffold path                            | Git blob                                   | Contents                                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/worker/src/manual-foreground/session.ts`      | `c6fb6360d6f1893aaf483329f9725acdc82454ea` | Throw-only foreground entry. Declarations add managed store locators, raw store inspection, the existing Firestore `TransactionIo` seam, staging I/O and a safe lineage progress result. |
| `apps/worker/src/manual-foreground/windows-root.ts` | `b739bbd015d6a19e401a4b751fd594c77fb3c663` | Windows inspection facts and throw-only root verification.                                                                                                                               |
| `apps/worker/src/manual-foreground/cli.ts`          | `c8d5225253dfb6040ea2bd2a3e921203f438fc44` | Top-level throw in both source and emitted Node invocations.                                                                                                                             |

## Acceptance mapping and RED evidence

Paths in this table are under `apps/worker/src/manual-foreground/`. Acceptance assertions depend on replacing the authorized throws in the implementation session.

| Criteria    | Test file and scenario                                                                                                                                                                        | Expected behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1        | `session.test.ts`, unsafe admission. `session.integration.test.ts`, collection-only.                                                                                                          | Refuse unsafe mode, target, private profile/root and finalization before effects. Confirm collection-only status with zero credential reads or AI POSTs.                                                                                                                                                                                                                                                                                                                                                                             |
| AC-2        | `session.integration.test.ts`, committed status and cadence deferral. `foreground-boundaries.integration.test.ts`, stale status and incomplete recovery.                                      | Check ten fresh available records, a closed record and a held record against durable state and the report. Preserve low and unranked entries. Reuse compatible work during cadence deferral. Stale status supplies no rank or display authority. A fresh row under the incomplete recovery fence supplies no reuse and cannot authorize a snapshot.                                                                                                                                                                                  |
| AC-3        | `session.test.ts`, no finalization headroom. `session.integration.test.ts`, final work window consumed by a source response. `foreground-boundaries.integration.test.ts`, continuation table. | A physical 429 parks beyond the first work window. Verify released ownership at useful wait, successor generation, 420-second command and 480-second ownership separation, five-second protected close, two-request cumulative cap, applicable provider day rollover before a third send, and no wait into the finalization reserve. A real close commit with both acknowledgement and readback lost stops continuation with an uncertain-close outcome.                                                                             |
| AC-4        | `session.integration.test.ts`, overlap and missing-allowance recovery. `private-first-test.integration.test.ts`, persistent lineage.                                                          | Refuse a concurrent duplicate; preserve an uncertain debit and committed records. Reopen after two managed daily restarts, compare durable state across each export/import, reconcile one report and refuse an unproven older checkpoint with unavailable progress and no quota credit. The older checkpoint case supplies its stale descriptor to admission without replacing current storage.                                                                                                                                      |
| AC-5        | `session.integration.test.ts`, 300 records and lost publication acknowledgement. `foreground-boundaries.integration.test.ts`, publication conflicts and source generation at staging.         | Reconcile the original exact snapshot after a physical no-replace link. Refuse when retained revision changes after staging or the destination already contains conflicting bytes. Preserve the existing file, issue no alternate snapshot and keep permitted durable progress.                                                                                                                                                                                                                                                      |
| AC-6        | `session.integration.test.ts`, required cleanup error. `private-first-test.integration.test.ts`, restart after resumed cleanup.                                                               | Withhold on failed removal, then resume cleanup before affected access. Check that the expired report and retained records remain absent after managed restart and the quota debit survives.                                                                                                                                                                                                                                                                                                                                         |
| AC-7        | `windows-root.test.ts`, controlled ACL and paths.                                                                                                                                             | Reject inherited access, a reparse ancestor, unsafe canonical placement, cross-volume staging and unreadable inspection. AC-5 also exercises the late authority recheck through staging.                                                                                                                                                                                                                                                                                                                                             |
| AC-8, AC-10 | Documentation                                                                                                                                                                                 | Owner's Session 1 scope reserves normative documentation edits for implementation.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| AC-9        | `private-first-test.integration.test.ts`, controlled owner-first-test admission.                                                                                                              | Use the separate persistent demo target and actual Firestore reads. Missing approval, foreign store or disallowed source operation stops source dispatch. Invalid Free/no-billing, data handling, quota lineage or credential binding stops the affected AI activity. Before credential access observe a durable reservation. At possible send observe the authorized attempt, charged request window and counted input, and verify pinned origin, model and question IDs. Require advisory and unqualified wording with no Q field. |
| TR-1        | `session.integration.test.ts`, source and emitted foreground entry.                                                                                                                           | Both child processes run with a sanitized environment and loopback socket guard, terminate within their bound and produce safe aggregate output.                                                                                                                                                                                                                                                                                                                                                                                     |

### Reached in this run

- The combined run produced **21 scaffold failures and 43 passing dependency regressions**. Three unit cases stopped at the foreground or Windows-root throw. Sixteen integration cases stopped at the foreground throw and two child processes exited 1 at the explicit entry throw. No new foreground behavior assertion was reached.
- The ordinary fixture verified loopback and executed its real setup, including synthetic allowance enrollment and the 300-record seed in the maximum-view case. The rollover scenario read and loaded its synthetic provider-day boundary before the scaffold.
- The private scenario started the pinned local image with a unique anonymous volume and verified its actual image, project, persistence flag, loopback bindings, Hub and Emulator response. The independent Firestore read confirmed the isolated target started empty. The first call to the foreground scaffold blocked subsequent admission, reservation, possible-start, restart and cleanup assertions.
- Windows Node `v24.22.3` and pnpm `12.23.0`. The ordinary disposable target used `demo-job-scout-test`, ports `8080` and `4400`, and no mounts. The separate persistent fixture used `demo-job-scout-first-test`, ports `8083` and `4403`, and removed the container and anonymous volume it created. Both targets bound only to loopback.

### Commands and results

The focused run executed once with this command. A subsequent type-only correction made the environment cleanup callback return void while keeping its effect.

```powershell
pnpm.cmd exec vitest run apps/worker/src/manual-foreground apps/worker/src/ingestion/status.test.ts apps/worker/src/screening/ranking-decisions.test.ts apps/worker/src/screening/source-ranking.test.ts apps/worker/src/screening/private-report.test.ts packages/firestore/src/ingestion/status.integration.test.ts apps/worker/src/screening/source-ranking.integration.test.ts apps/worker/src/screening/private-report.integration.test.ts --reporter=dot
```

| Command                                                                                                                                          | Result                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Combined Vitest command above                                                                                                                    | Exit 1, 21 scaffold failures, 43 regression passes, 12 files.                         |
| `pnpm.cmd build`                                                                                                                                 | Passed.                                                                               |
| `pnpm.cmd exec prettier --check apps/worker/src/manual-foreground` and `pnpm.cmd exec eslint --max-warnings=0 apps/worker/src/manual-foreground` | Passed.                                                                               |
| `pnpm.cmd lint:architecture`, `pnpm.cmd lint:skills`, `pnpm.cmd typecheck`                                                                       | Passed.                                                                               |
| `pnpm.cmd check`                                                                                                                                 | Stopped in Prettier on the untouched untracked `docs/early-m3-task-m-issue-draft.md`. |
| `git diff --check` and blob comparison against the committed candidate                                                                           | Passed.                                                                               |

## Pre-freeze review and implementation-stage checks

The new status cases vary one authority condition at a time. The continuation table shares one 429 and the real owner/ledger path across its four distinct termination cases. It uses the existing Firestore I/O fault seam for uncertain close. The stage and link cases use actual file writes and the same publisher effects. The persistence helper manages only the container it creates, with bounded startup, restart and removal. The private test reuses the established Jobicy feed and Decisions response and inspects the exact justified storage, allowance and request boundaries. The normalized wire, decoder, detailed quota and renderer matrices remain in the merged suites.

The following require working implementation and should be recorded against GREEN and the final PR head.

- Run the managed restart and cleanup sequence and verify exact accepted work, debits and pending liabilities across two daily cycles. The fixture reserves loopback ports 8083 and 4403 and needs Docker and the existing pinned local Emulator image.
- Measure the physical local storage, index and checkpoint footprint of the 300-record scenario. Record actual cleanup, publication and readback times and show that the measured reserve fits the overall bound. Capture the Issue's coverage accounting, phase timings and sample sizes from the implemented command.
- Run the developer Windows rehearsal using a disposable synthetic root. Record effective owner-only ACLs, inherited access and junction refusal, same-volume no-replace publication, authority recheck, exact readback and cleanup. The RED path facts specify refusal behavior.
- Verify unchanged protected bytes, run the Worker container smoke with the implemented entry, and apply the reviewed amendment and operating instructions before the final PR.

Candidate for owner freeze review. Each new executable scenario stopped at an authorized scaffold in this session. No implementation behavior, live operations or PR were introduced.
