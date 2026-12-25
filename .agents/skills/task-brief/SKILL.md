---
name: task-brief
description: Turn a short request into a structured, reviewable task specification before writing code, with explicit goal, context, constraints, prohibitions, output format and measurable acceptance criteria.
---

# Task Brief

Use this skill for meta-planning when a request is small-to-medium (or before drafting a full PRD/Issue) and needs a crisp, reviewable specification before implementation. Do not edit production code until the owner approves the brief.

## Workflow

1. Read relevant repository files, contracts and [AGENTS.md](../../../AGENTS.md) so implicit project rules (ESLint, Prettier, TypeScript, architecture boundaries) are not duplicated in the brief.
2. Ask at most one compact round of clarifying questions if critical decisions (priority trade-offs, compatibility, or output format) are ambiguous.
3. Produce a concise brief using the five mandatory sections below and pause for owner review.
4. Once approved, execute strictly within the agreed scope and acceptance criteria (or escalate to `prd` → `plan` → `issues` if the task turns out to be a multi-module feature).

## Required brief structure

1. **Goal** — one or two sentences stating the concrete outcome.
2. **Context** — affected files/modules, public contracts, compatibility versions, and concrete input examples with their sources (JSON, Firestore, HTTP, memory, env).
3. **Constraints and prohibitions** — security boundaries (validation, path traversal, secrets), priority order (e.g., `Security > Correctness > Free-tier cost > Latency`), measurable numeric bounds (ms, MB, reads, or timebox), and explicit **Do NOT** rules (no new dependencies without approval, no schema changes, no non-TS runtimes, no unrelated refactors).
4. **Expected output format** — exact deliverable shape (minimal scoped diff, ADR, checklist, comparison table, Mermaid diagram, TypeScript typings, or bounded summary).
5. **Acceptance criteria** — numbered, observable, self-checkable criteria with concrete verification commands or tests; no vague unmeasured goals ("fast", "low memory", "efficiently").

## Scope guard

Apply [Complexity justification](../../../docs/engineering-standards.md#complexity-justification--kiss-and-yagni). If an error or tempting optimization appears outside the brief's scope during execution, note it separately instead of drifting from the approved goal.
