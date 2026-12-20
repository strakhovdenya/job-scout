# Issue #49 Implementation Engineer handoff

## Approved scope and baseline

The published Issue body passed the canonical validator and matched SHA-256
`088b20fea89f0c0ff77e37043ec786acf99fe050ff80664e87b8dd15a10838f2`.
The PRD and plan match revision 8 at `3b5beb2d2bd674b8b8ca38a19978b0adbe4add8c`.
The task branch is `feat/49-private-markdown-report`, based on
`56926f4c6dc7a7161100461cc73780b6c3d4d6b4`. The corrected RED candidate is
`b66885f39e3a745a187f237a8002da86a62a7a0a`. All five protected paths matched
their recorded blob IDs in the RED commit, the handoff head
`1eb1cd597e06a9d2ece9e1870648e83b719266f0`, the index and unfiltered working
files before implementation. [Issue #49](https://github.com/strakhovdenya/job-scout/issues/49) ·
[Test Engineer handoff](issue-49-test-engineer-handoff.md)

## Acceptance evidence

| Criteria          | Evidence                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1 and AC-2     | Frozen projection tests cover ordering, navigation, full normalized facts, missing values and separated model observations. The Worker Emulator case proves that projection includes both an accepted rank and a record beyond the ranking page. |
| AC-3              | The frozen hostile-content case checks that title, origin, URLs, description, profile and excerpt stay inside literal delimiters.                                                                                                                |
| AC-4 through AC-6 | Frozen publication tests exercise late withdrawal at the stage barrier, cleanup refusal, exact replay, no replacement, and retention. The Firestore case checks withdrawal, cleanup fencing, exhausted bounds and a verified empty inventory.    |
| AC-7              | The architecture and local development guide document the offline report boundary, root checks, report retention, withheld outcomes and deferred activation.                                                                                     |

RED on Windows, Node `24.22.3` and pnpm `12.23.0`, produced six intended unit
failures and 42 passing historical cases using the focused command in the Test
Engineer handoff. The isolated three-file integration command reached both
missing read/projection scaffolds and passed the seven historical cases.
The first GREEN run passed all 48 focused unit tests and all 13 cases across
the five affected Emulator files. Port 8080 hosted a disposable demo Emulator.
The owner-managed 8082 Emulator was left untouched.

The supplementary unit case serializes competing publication attempts at the
staging barrier and refuses a replay of the same session with a different
timestamp. Existing discovery and CI configuration apply to the same frozen
cases and the new case.

## GREEN-to-REFACTOR review

- The retained-view read reuses the bounded Jobicy query and source permission
  predicate. It reconciles the stored count with the query result, including
  zero rows. The final generation binds source and store identity, policy,
  freshness dispositions, retained facts, and the rank inventory already
  read in the transaction. This closes the concurrent rank-invalidation gap
  without adding a read or a report database.
- Report projection checks accepted rank compatibility through existing Core
  and Firestore APIs. Reuse classification uses the accepted attempt and
  caller-supplied session command IDs. One literal-block renderer handles
  all external text and copies destinations as supplied.
- A directory lock coordinates root-wide count, byte and purge decisions
  between publishers. Exclusive staging, the no-replace filesystem link and
  exact readback serve separate failure cases. The default stage is flushed
  before publication. Failed cleanup withholds acknowledgement.
- Scope and security review covered source permission, hostile text, private
  paths, interrupted readback, storage budgets, test discovery and secrets.
  The report path adds no deployment, service endpoint, dependency or provider
  activity. A stranded lock after process termination requires owner-verified
  local recovery. Windows ACL and reparse-point approval remain obligations
  of the root verifier. The inventory validates managed paths and the Markdown
  header of historical snapshots. Exact digest verification is for the
  current session being published or reconciled.

The draft PR records the final head and verification against that head.

## AC-5 review follow-up

The supplementary regression leaves the linked stage and final file on disk
and recreates the empty lock left by an interrupted publisher. The original
publisher fails safely if the lock is present. After verified lock recovery
the retry accepts only the expected two private names with the same device
and inode, counts them as one report, and checks current authority and exact
content before unlinking the stage. An external third link, mismatched
readback or unconfirmed stage removal withholds acknowledgement.
