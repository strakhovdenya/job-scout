# Issue #52 Implementation Engineer handoff

## Approved baseline

- Published Issue body SHA-256 `d107886090d166493e34c44991ec248494de02d0a223e6ec16c8a60fc4fea124`.
- Merged base `f46ffeee93dc2d2a6e886bee240e0b278d426b4d`, original frozen candidate
  `8dd6d395139875cb55b5d5aad57b8f3257927e4e`, and owner-approved replacement
  `8dd8540e7fe97611464293e5ef3aaa51ad49e4d5`.
- The replacement changes only the synthetic vacancy description. Its new blob is
  `7e82508e8d5a1e42e75ea96ae57eef4172d3ac45`. The existing Decisions request
  builder and decoder offered and accepted `sentence_2` at span `[1, 38, 46]`.
  The other six protected files retain the original hashes. [Baseline record](issue-52-test-engineer-handoff.md)
- The focused RED command in the baseline record ran against the existing branch
  before implementation and again after the correction. Each run exited 1 with
  21 scaffold failures and 43 passing dependency regressions. Both disposable
  targets used the pinned local image. Port 8082 remained outside the rehearsal.

## Developer Windows rehearsal

On Windows, a fresh directory under the default temp location inherited five
non-owner allow entries even when the Node fixture supplied POSIX private modes.
The focused Windows integration runs therefore used a disposable temp parent with
an explicit owner ACE inherited by its child directories and files.

A separate rehearsal verified the owner-only root, refused a child inheriting an
allow ACE for other identities, and refused a junction into the admitted root.
The existing no-replace publisher staged and linked one synthetic report on the
same volume. The publisher checked current authority twice. Exact readback and
the independent digest reconciliation passed. Expiry cleanup removed the report
and left the root empty. The rehearsal removed its disposable filesystem objects.

| Windows operation                            | Observed time |
| -------------------------------------------- | ------------: |
| Synthetic publication and publisher readback |      1,413 ms |
| Independent exact digest reconciliation      |        959 ms |
| Verified expiry cleanup                      |        586 ms |

This sample covers the Windows filesystem boundary on a small synthetic report.
Maximum-report storage and finalization measurements are recorded separately.

## Maximum synthetic report and physical footprint

The developer rehearsal used 300 retained Jobicy fixture records, a one-request
controlled allowance, a 30-minute ceiling and a 30-second finalization reserve.
It completed in 15,382 ms after a separate 9,379 ms seed. The report contained
all 300 status-confirmed entries, including 299 unranked entries, and occupied
507,042 UTF-8 bytes. The feed returned no new records, so the discovery-cohort
coverage rate was unavailable. The retained cohort had 300 fresh available,
one newly ranked and no reused or fresh unavailable records. The test target
used an owner-private Windows temp parent and the verified disposable loopback
fixture Emulator. The measurement harness was disposable.

| Maximum-view measurement                                    |  Observed value |
| ----------------------------------------------------------- | --------------: |
| Stage write and sync                                        |        16.55 ms |
| Same-volume no-replace link                                 |        14.99 ms |
| Physical report readback                                    |         0.69 ms |
| Stage removal                                               |         0.68 ms |
| Required expiry cleanup with private-root and file checks   |       942.98 ms |
| Synthetic source response p50 / p95, four controlled GETs   |  0.20 / 0.44 ms |
| Synthetic Decisions response p50 / p95, one controlled POST |  4.04 / 4.04 ms |
| Completed ranks per elapsed foreground minute               |            3.90 |
| Emulator checkpoint, measured in the disposable container   |   936,077 bytes |
| Emulator writable layer with checkpoint                     | 1,060,864 bytes |
| Index configuration in the pinned local image               |       160 bytes |

The physical Emulator export contained the data shard, its collection and overall
export metadata, and the Firebase export metadata. The index configuration was
measured separately from the export. This run did not obtain a separate count of
the Emulator's in-memory index bytes. Status and finalization exercised the
indexed source and document identity queries on the actual local Emulator.

The Windows byte-ceiling rehearsal used a separate exact 4,194,304-byte
synthetic Markdown document. Publication with private ACL checks and publisher
readback took 2,233.69 ms. Independent digest readback took 1,328.47 ms and expiry
cleanup took 1,659.01 ms. Their combined 5,221.17 ms fits the 30,000 ms reserve
in this controlled sample. The measured report-size and elapsed bounds are
synthetic evidence. They supply no provider capacity or ranking quality claim.

The 12-record fixture provides the distinct discovery-cohort measurement. It
returned 12 valid distinct observations with ten fresh available, one fresh
unavailable, one held, one newly ranked and nine available unranked. The
status-resolution count was 11/12 and the resolved-or-ranked coverage count was
2/12. The second session deferred collection and reused the accepted rank.
The frozen continuation cases pair a 425-second synthetic quota wait with
verified successor ownership, cumulative request bounds and cutoff behavior.

## Implementation review

The foreground command composes the existing #10 ingestion pass, the Decisions
reservation and settlement, and the #49 publisher. The committed status reader
uses the retained identity and policy fingerprint in the existing source
transaction. The added durable session record carries ownership, elapsed budget,
command sequence and exact publication witness. It relies on the screening
command debit for continuation and the existing allowance and settlement records
for provider accounting.

The refactor batched Windows ACL inspection and the report's rank-inventory
read. After the request cap, the foreground path leaves untouched misses for
the final report instead of registering work that cannot dispatch. The
publisher still rechecks the full durable generation and effective private
path at the publication boundary. The persistent role exports to a child of
the volume mount because Firebase's atomic rename fails on the mount point.
The rebuilt local image demonstrated the correct shutdown export. The private
frozen scenario then passed two clean daily restarts with exact quota continuity
and verified expiry cleanup.

The review checked the exact Jobicy and Gemini destinations, public-address
checks, TLS, durable reservation before credential access, exclusive store and
request-window binding, and the ACL and readback boundaries. Neither the CLI
output nor the child processes used for ACL and Docker inspection include the
provider credential. The default Worker and deployment entries retain their
existing behavior. No dependencies or lockfile entries changed.

The architecture check caught a circular type dependency from the coordinator
through its collection and activation modules. The follow-up moved the shared
input and effect types into one contracts module while keeping the frozen entry
imports valid. The local Worker image built and passed its internal-network
smoke test. The published Issue body passed `pnpm lint:issue`.

`pnpm check` locally stopped at Prettier on the unchanged untracked
`docs/early-m3-task-m-issue-draft.md`. Changed-file format verification and the
other gates run independently. The general historical evaluation suite remains
a CI check because its local fixture launches an Emulator on port 8082. The
foreground suite and its directly related local regressions use separate
disposable fixture ports.

## PR #53 review follow-up

- Exact historical readback now requires current source policy and clear source
  and derivative cleanup fences. The bounded inventory check includes derivatives
  whose vacancy has already been removed. Ordinary vacancy closure and stale
  status leave an otherwise authorized historical report eligible for reconciliation.
- Before collection, the existing Firestore report reader takes a bounded
  sizing view of retained rows, including rows that a status refresh could
  confirm. It reserves report bytes and checks the work deadline before source
  or AI effects. The post-collection size check and publication authority
  verification still cover changes after that preflight.
- The supplementary review regressions cover source cleanup, pending derivative
  erasure, reconciliation after closure, and refusal of an oversized retained
  view with zero source requests, credential reads or AI requests. They reuse
  the controlled foreground fixtures in a separate test file. The approved
  replacement baseline and its seven protected files remain unchanged.
