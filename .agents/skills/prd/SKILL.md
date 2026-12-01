---
name: prd
description: Draft and revise the JobScout product requirements document for a scoped feature or epic.
---

# Prd

Read the approved discovery scope, product vision, roadmap, affected code and relevant ADRs. Confirm dependencies and write down unknowns. Resolve material scope forks with the owner. Use the [canonical PRD](../../../docs/templates/prd.md) and preserve every epic exclusion and criterion. Mark added criteria and explain their origin.

Describe observable behavior, expected outcomes, constraints, edge cases and failure scenarios. Keep implementation choices for the technical plan. State invariants and actual variation points. In epic mode propose candidate slices mapped to criteria and optionally recommend an integration branch.

Before seeking approval, apply [Complexity justification](../../../docs/engineering-standards.md#complexity-justification--kiss-and-yagni) to requirements, restrictions and non-goals. Record the concrete user need behind material requirements and restrictions in the PRD. Omit constraints motivated solely by theoretical completeness or generalized applicability. Verify scope and traceability, then present the draft for explicit owner approval of that revision. An approval authorizes technical planning within that scope.
