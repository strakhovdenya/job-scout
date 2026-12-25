---
name: code-simplifier
description: Review JobScout code for clarity and cohesion while preserving behavior. Required before freezing independent tests and during GREEN-to-REFACTOR.
---

# Code Simplifier

Read [AGENTS.md](../../../AGENTS.md), the [engineering standards](../../../docs/engineering-standards.md)
and the approved scope. Use [clean-code-ts-react](../clean-code-ts-react/SKILL.md)
to reason about names, cohesive modules and test readability. Limit review-driven
changes to authorized work. Check actual callers, public outcomes and effects
before editing. Apply [Complexity justification](../../../docs/engineering-standards.md#complexity-justification--kiss-and-yagni) to determine whether the
underlying mechanisms, abstractions, test scenarios and infrastructure are necessary.
Preserve approved behavior, security, resource limits and frozen artifacts.

- Before freezing independent tests, review determinism, test names, visible
  inputs and precise expectations. Examine behavioral diversity, redundant scenarios,
  fixture size, helper complexity and whether instrumentation needs its current generality.
- During implementation and after GREEN, look for unnecessary generalization, concurrency,
  indirection, coordination and duplicate validation. Review control flow, responsibility,
  module granularity, isolation and coupling using SOLID, GRASP and GoF principles. Keep
  diffs minimal outside the authorized scope while preserving public contracts, error
  details, ordering, cancellation and cleanup.
- Record concrete findings and their disposition in the existing handoff. Retain existing structure
  when a change adds indirection or would exceed the approved scope. Rerun applicable checks
  after review and verify frozen bytes.

## JobScout examples

- [Control flow](references/control-flow.md)
- [Helpers and reuse](references/helpers-and-reuse.md)
- [Behavior-preserving refactors](references/behavior-preserving-refactor.md)

## Provenance

Adapted from [pproenca/dot-skills Code Simplifier 1.0.7](https://github.com/pproenca/dot-skills/tree/cf93c57cac89d6fc3e4194686000411567f5caf3/skills/.curated/code-simplifier)
at `cf93c57cac89d6fc3e4194686000411567f5caf3`, origin
`skills/.curated/code-simplifier`. The JobScout adaptation uses AGENTS.md for
context discovery, replaces general heuristics with the two-session review
procedure and supplies three TypeScript examples. See the retained [MIT license](LICENSE)
and the [pinned Home Budget guidance](https://github.com/strakhovdenya/home-budget/blob/15612183ea529d7b21a82ee69e42831611eccfa7/AGENTS.md)
for the scope and review precedent.
