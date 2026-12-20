# Issue #47 Implementation Engineer handoff

## Approved scope and baseline

The original published Issue body matched SHA-256
`e72e9b2601700925667133cc4db546d60745d452c82a11341ea4032338fa16ff`.
The owner approved adding `packages/core/src/screening/input.ts` solely for the
profile-independent vacancy projection used by AC-3. The re-fetched amended body
matched SHA-256 `89d2742a5a26ac9c6f93e88e7d13983f39862f6feeb7d834188e5dc63069ca4e`.
The original and amended bodies both passed `pnpm.cmd lint:issue`. The amendment
kept the approved acceptance criteria and frozen test commit.
[Published Issue](https://github.com/strakhovdenya/job-scout/issues/47)

The task branch is `feat/47-offline-source-ranking`. Its approved main base is
`2bc2278d2d15dc1a730d9c8a276cb6206c24e862`. The frozen test commit is
`929a1b88ca33c472828f4b8c162ac489ba7684af`. Use the six explicit paths in the
Test Engineer handoff. The #45 baseline is
`d64de5599352dbb1a7aa5d8deca492475eddbb6c`. Both supplementary #45 regressions are
anchored to the approved main base. The owner draft is outside the task diff.
[Test Engineer handoff](issue-47-test-engineer-handoff.md) · [Frozen baseline procedure](test-baseline.md)

## Acceptance evidence

The owner approved a frozen fixture correction during PR #48 review. Original
baseline `929a1b88ca33c472828f4b8c162ac489ba7684af` is superseded by
`b05f6ccc7609239f952ebd2f740de944bbba72e2`. The only protected change adds
`readCurrentAuthority: vi.fn().mockResolvedValue(true),` to the Worker
fixture. Its replacement Git blob is
`34ac7972d226f4f3a060159ad44594c19210d381`. The other five #47 blobs,
eleven #45 blobs, and both historical supplementary tests match their respective
baselines.

The review fixes require fresh authority for every displayed member, compare
the current requested compatibility before returning either a reused or newly
settled rank, and reserve storage before page reads and each opportunity. The
opportunity allowance is 134 reads and 44 writes, including the subsequent rank
and case readbacks. Focused supplementary tests cover lost authority, a previous
profile rank, and insufficient storage for an initial opportunity.

| Criterion     | Evidence                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1 and AC-2 | Frozen Worker unit cases exercise bounded page continuation, the five-second close boundary, applied status gates and provider-time freshness. Worker and Firestore budget work separately from the protected close.                                                           |
| AC-3 and TR-1 | Frozen Worker Emulator case compares physical starts, ordinals and exact request reconstruction across overlap, continuation and rebind. A source transaction checks the shared Core vacancy projection and maintains applicability beside immutable generating evidence.      |
| AC-4 and TR-3 | Frozen Emulator cases verify current and predecessor limits, four participations, interrupted retirement, stale provenance and oversized input deferral.                                                                                                                       |
| AC-5 and TR-2 | Frozen Worker and repository races verify stale-source refusal, an attributable debit without current rank, exact replay and settlement acknowledgement faults. Source readback checks the accepted attempt and its bound settlement proof.                                    |
| AC-6          | Three frozen restart cases retain the original 429 attempt and debit and check due, withdrawn-authority and exhausted-allowance paths. Equal-revision feed replay preserves pending work when the effective projection matches.                                                |
| AC-7 and TR-4 | Frozen Emulator case removes the source row, interrupts erasure and verifies exact keys, surviving liability and stale-writer refusal. The supplementary test loses acknowledgement after the erasure mutation commits and resumes from the retained exact deletion inventory. |

Expected RED reproduced on Node `24.22.3` and pnpm `12.23.0`. The unit command
reached the Worker scaffold twice. The dedicated integration command reached the
Firestore scaffold nine times and the recovery-hold registration defect once.
The first GREEN run passed all ten frozen integration cases. The final commands,
protected-file comparison, PR head and hosted results are recorded in the PR
handoff so the evidence can refer to the exact verified commit.

## GREEN-to-REFACTOR review

- **Projection and authority.** Core owns vacancy segments and facts and retains
  the existing contact filtering, normalization, limits and versions. Firestore
  validates current ingestion control, the source marker, policy fingerprint,
  exact member and freshness inside dependent transactions. Worker rechecks
  display authority after work. The existing transport still owns one-use loopback
  authorization and the last synchronous dispatch checks.
- **Reuse and quota.** The source-qualified key and two-slot inventory address
  distinct needs. The first separates source work from evaluation campaigns. The
  second bounds current applicability and discovery after source removal. Exact
  generating evidence and eligibility remain in the Decisions work and attempt
  rows. Replays of unchanged work no longer create redundant registration
  proofs. A source authorization refusal can abandon a provably unsent reservation
  through the existing ledger path.
- **Cleanup and complexity.** Two bounded transactions have distinct purposes.
  The first records exact deletion keys with the erasure. The second verifies
  absence before discarding discovery. This covers a committed mutation with a
  lost acknowledgement and avoids a second archive or an unbounded attempt/proof
  scan. Terminal fixture evidence can hold a still-retained vacancy until the
  separate bounded authority sweep verifies the source row is gone.
- **Review bounds.** A selection of `n` members charges at most `3 + 2n` reads
  including the lookahead. A Worker opportunity reserves 134 reads and 44 writes
  per attempt, covering the ordinary attempt plus reconciliation and exact
  readback at the bounded retry limit. The Worker also reserves 43 reads and six
  writes for registration and its initial readbacks and five reads for final
  display authority. The maintenance slice reserves 166 reads, two writes and
  72 deletes including the authority sweep. The work-inventory portion uses an
  upper bound of 104 reads, two writes and 48 deletes per member. The overall
  caps remain 25,000 reads, 6,000 writes and 3,000 deletes. The Worker preserves
  420 seconds of command time and the existing 480-second ownership and
  five-second close boundaries.
- **Measured cleanup and serialization.** The supplementary lost-ack scenario
  measures 13 transaction/step reads, one write and five deletes across the
  interrupted and resumed cleanup, plus the two inventory query reads and the
  final authority query. The frozen size case checks the 40,960-byte encoded input,
  10,240-byte metadata, 51,200-byte work, 4,096-byte attempt and 1,024-byte proof
  caps. The frozen fixture probe measured 39,694 bytes for the near-bound
  ingested row, 40,793 bytes for its encoded input and 63,416 bytes for the POST.

## Limitations

This is the controlled fixture entry. It uses synthetic profiles, status evidence,
responses and quota. The owner-managed Emulator is outside local verification.
Evaluation-role integration belongs to hosted CI. #10 remains the dependency for
real source status, and Markdown reporting, foreground composition, qualification
and activation remain separate scopes.
