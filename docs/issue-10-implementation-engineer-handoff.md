# Issue #10 Implementation Engineer handoff

## Approved scope and baseline

- [Issue #10 revision 3](https://github.com/strakhovdenya/job-scout/issues/10) · published UTF-8 body SHA-256 `05b3f80a40211e28c3d98b6756c875f9f7c0caf35b76f35039536fd02a8781c4`.
- Branch `feat/10-jobicy-status`, base `2f528aeb1f02925783c1eb011f01755ce4b48756`, frozen RED `1b934bdf2885304965930bb9bbeaf30b61823cc6`, Test Engineer handoff `9dbfbf8187f0c77bd91b4b022c62a0a82c764086`. [Protected path list](issue-10-test-engineer-handoff.md#protected-files)
- Implementation code commit `cd4c6152fdd4dbe4d0d8e415bf6efb1e1e623212`.
- Verified ancestry and checked literal paths with `git diff --exit-code --no-ext-diff --no-textconv --no-renames` across the candidate, branch head, index and working tree. Compared the nine listed blobs against `git rev-parse` and unfiltered `git hash-object --no-filters`. Reviewed 166 protected and historical paths, including discovery, CI, earlier tests, fixtures and handoffs. The Test Engineer handoff matches its separate handoff commit.

## Acceptance and verification

| Criterion     | Observed evidence                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1          | Scripted GET adapter checks cover integer request IDs, response shape, unexpected and contradictory IDs, omitted members and invalid or future provider time. Accepted evidence retains both timestamps.                                                                             |
| AC-2          | Emulator replays matching provider time, preserves confirmed history on stale or contradictory checks, verifies the exact 24-hour active boundary and preserves first-seen identity on reopening. The inherited feed behavior preserves availability on empty and failed traversals. |
| AC-3          | Worker tests cover 1, 100, 101 and 2,800 retained IDs, ordering, deadline and wait behavior. Emulator checks definitive failure order, unsent eligibility and 56 charged physical-attempt reservations with synthetic receipts. The 57th reservation is refused.                     |
| AC-4 and TR-1 | Emulator exercises the interrupted two-member set, ordered slices, exact replay, takeover, collection and admission gates, pending coverage, valid unknown and removal with reconciled counts. The HTTP receipt leaves application open before the first chunk.                      |
| AC-5          | Emulator exercises faults before commit, after physical commit, with unavailable readback and after a successor takes the fence. Frozen tests compare caller results with independently read durable state and count SDK callbacks.                                                  |

Toolchain was Node `v24.22.3` and pnpm `12.23.0` on Windows. The focused unit
command below initially failed all 25 cases at authorized scaffolding. The
exact `status.integration.test.ts` RED run recorded one pass, five reached
behavior failures and eleven scaffold failures.

```powershell
pnpm.cmd exec vitest run --project unit apps/worker/src/ingestion/sources/jobicy-status.test.ts apps/worker/src/ingestion/status.test.ts packages/core/src/ingestion/availability.test.ts --reporter=dot
pnpm.cmd exec vitest run --project integration packages/firestore/src/ingestion/status-allowance.integration.test.ts packages/firestore/src/ingestion/status.integration.test.ts packages/firestore/src/ingestion/repository.integration.test.ts packages/firestore/src/ingestion/allowance-and-capacity.integration.test.ts apps/worker/src/ingestion/run-admission.integration.test.ts apps/worker/src/ingestion/test-fixtures/jobicy-run/shared-allowance.integration.test.ts --reporter=dot
```

- Focused unit passed all 25 cases. The six-file Emulator run passed all 66 cases. The supplementary `packages/firestore/src/ingestion/status-allowance.integration.test.ts` exercises the durable 56-attempt ceiling with 28 retained synthetic IDs and no HTTP transport.
- `pnpm.cmd test --maxWorkers=2 --reporter=dot` passed 752 cases with one existing skip across 81 files. An earlier concurrent run with three workers timed out in nine screening and craftsmanship cases. The retry passed with the same tests and discovery.
- Docker inspection and a live loopback probe verified the disposable Emulator at `127.0.0.1:8080`, project `demo-job-scout-test`, with persistence disabled and zero mounts. Local integration used only the explicit paths above.
- `pnpm.cmd exec node --conditions=@job-scout/source apps/worker/src/ingestion/fixture-cli.ts run` exited 0 on that fixture with two feed attempts, one status attempt, one open check and zero pending. The separate `health` call reported a closed batch and clear recovery marker.
- `docker build --file apps/worker/Dockerfile --tag job-scout-worker:issue-10 .` and `sh scripts/smoke-worker.sh job-scout-worker:issue-10 job-scout-firestore-emulator:local` passed during local development. The smoke used an internal disposable network and the built Worker bootstrap. The hosted container job verifies the exact PR head.
- `pnpm.cmd lint`, `pnpm.cmd lint:architecture`, `pnpm.cmd lint:skills`, `pnpm.cmd typecheck`, `pnpm.cmd build`, published Issue contract validation and formatting of changed files passed. `pnpm.cmd check` stopped at formatting on the owner's existing untracked `docs/early-m3-task-m-issue-draft.md`. Both owner drafts are preserved.

## GREEN-to-REFACTOR review

- Reused the feed reservation, post-resolution admission, receipt, deadline and shared command allowance for status. A batch hold reserves its two possible physical attempts and bounded status writes before dispatch. The status run has its own wait and outcome, with shared sequencing, request spacing and source limits.
- Retained the existing two-callback transaction and readback boundary. The last-step witness stores sequence, a payload fingerprint and safe counts. The ordered member list and recovery coverage stay in process memory. A replacement process cannot reconstruct predecessor application authority from a replayed reservation.
- Retained one paginated, projected scan for a recovery sweep's fixed membership and another projected scan to check committed vacancy evidence and matching control/source counts at completion. The final scan avoids full vacancy hydration. A pending observation can account for its batch slot and cannot satisfy recovery. Reconciled removal can satisfy coverage only within the fixed set.
- The fixture Worker smoke caught two integration details. Finalization now preserves applied status accounting, and fixture waits round up to avoid a sub-millisecond early wake being treated as an unmet request-spacing gate.
- Reviewed the implementation against public package boundaries, historical test discovery, credentials and generated files. No schema migration, dependency, index, transport activation or deployment change was required. The fixture CLI supplies status capability explicitly so existing feed-only callers can retain their existing contract.

## Pull request and limitations

The draft PR records the final head SHA, hosted check results and links for that
head. The local Worker and Emulator evidence uses synthetic data. Production
Firestore index behavior, live source behavior and pilot readiness remain
outside this verification.
