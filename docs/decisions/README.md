# Architecture decisions

These records describe accepted project choices and explicitly identify future deployment assumptions. Use the [ADR template](../templates/adr.md) for a new decision or a dated amendment.

- [ADR-001 — Modular workspace and framework-independent core](001.md)
- [ADR-002 — Next.js web and a finite Worker](002.md)
- [ADR-003 — Firestore adapter and local-first emulation](003.md)
- [ADR-004 — Google ADK TypeScript and model boundary](004.md)
- [ADR-005 — One production project and bounded resource use](005.md)
- [ADR-006 — Conservative preliminary screening](006.md)
- [ADR-007 — Codex skills and architecture verification](007.md)
- [ADR-008 — Direct screening rank store and simplified Cloud Run execution](008.md)

The 2026-12-01 Early M3 amendments record approved planned behavior for [local storage and checkpoints](003.md#2026-12-01--early-m3-amendment), [the ADK boundary](004.md#2026-12-01--early-m3-amendment), [free-only inference](005.md#2026-12-01--early-m3-amendment) and [exclusion proof and reuse](006.md#2026-12-01--early-m3-amendment). See the [approved plan](../m3-early-screening-technical-plan.md).

Early M3 revision 5 updates [local continuation](003.md#2026-12-01--early-m3-amendment), [attempt ownership](004.md#2026-12-02--proposed-recovery-amendment), [quota](005.md#2026-12-01--early-m3-amendment) and [model classification](006.md#2026-12-02--proposed-classification-amendment).

Early M3 revision 6 records [group persistence and continuation](003.md#2026-12-03--prospective-v3-group-ownership), [the compact ADK boundary and compatibility](004.md#2026-12-03--prospective-v3-screening-invocation), [physical metering](005.md#2026-12-03--prospective-v3-metering-correction) and [evidence-linked explanations](006.md#2026-12-03--prospective-v3-reasons-and-source-facts).

## Early M3 revision 7

The owner approved the ranking PRD and technical plan on 2026-12-13. The immutable revision 7 links are recorded below. The prospective amendments record [ranking persistence and lifecycle](003.md#2026-12-13--prospective-ranking-persistence-and-lifecycle), [the singleton ADK route and verifier](004.md#2026-12-13--prospective-singleton-adk-ranking), [120B Free-only accounting and continuity](005.md#2026-12-13--prospective-gpt-oss-120b-free-only-ranking) and [advisory semantic priority](006.md#2026-12-13--prospective-semantic-review-priority). The [revision 6 PRD](https://github.com/strakhovdenya/job-scout/blob/388087089acb46b37afd032fc1029962a0dad201/docs/m3-early-screening-prd.md) and [technical plan](https://github.com/strakhovdenya/job-scout/blob/388087089acb46b37afd032fc1029962a0dad201/docs/m3-early-screening-technical-plan.md) remain the immutable historical references.

## Early M3 revision 8

The owner selected Gemini Decision 2 Variant B as the intended primary ranking candidate. The [PRD](../m3-early-ranking-prd.md) and [technical plan](../m3-early-ranking-technical-plan.md) record the approved migration design. Implementation, exact-route qualification, Free eligibility, privacy compatibility and initial activation remain pending. See the amendments on [storage and provenance](003.md#2026-12-18--gemini-ranking-storage-and-provenance), [Decisions REST](004.md#2026-12-18--gemini-decisions-rest-boundary), [Free-only accounting](005.md#2026-12-18--gemini-decisions-free-only-accounting) and [advisory observations](006.md#2026-12-18--gemini-review-priority-and-advisory-observations). The GPT-OSS ranking path shipped in [#41](https://github.com/strakhovdenya/job-scout/issues/41). The [revision 7 PRD](https://github.com/strakhovdenya/job-scout/blob/503f854f9a4a0c973a2c949d61784eb7b25b65cd/docs/m3-early-ranking-prd.md) and [plan](https://github.com/strakhovdenya/job-scout/blob/503f854f9a4a0c973a2c949d61784eb7b25b65cd/docs/m3-early-ranking-technical-plan.md) preserve its approved scope.
