---
name: clean-code-ts-react
description: Apply JobScout craftsmanship when writing or reviewing JavaScript, TypeScript, React, or tests. Required for both engineering roles.
---

# Clean Code for TypeScript and React

Apply the binding [engineering standards](../../../docs/engineering-standards.md)
and the approved contracts before choosing a design. Use this skill for new or
directly edited code and tests, including both independent engineering roles.
Use [code-simplifier](../code-simplifier/SKILL.md) for the pre-freeze review or
GREEN-to-REFACTOR pass.

1. Describe what each module owns and what would cause it to change. Put related
   behavior together and trace dependencies through the public package boundary.
2. Name domain values, stages and outcomes so readers can follow one level of
   abstraction at a time. Keep the path from external input through validation to
   typed domain behavior visible.
3. Choose a helper when it makes an operation, invariant or test seam clearer.
   Share rules that must evolve together and keep independently changing policies local.
4. Read tests as scenarios. Keep the inputs, action and observable result visible
   and keep fixtures and helpers focused. Preserve frozen artifacts.

## JobScout examples

- [Module cohesion](references/module-cohesion.md)
- [Readable boundaries](references/readable-boundaries.md)
- [Test readability](references/test-readability.md)

## Provenance

Adapted from [pproenca/dot-skills Clean Code 1.0.2](https://github.com/pproenca/dot-skills/tree/cf93c57cac89d6fc3e4194686000411567f5caf3/skills/.experimental/clean-code-ts-react)
at `cf93c57cac89d6fc3e4194686000411567f5caf3`, origin
`skills/.experimental/clean-code-ts-react`. The JobScout adaptation replaces
the upstream rule catalog with three project examples covering cohesion,
validated boundaries and test scenarios. See the retained [MIT license](LICENSE)
and the [pinned Home Budget guidance](https://github.com/strakhovdenya/home-budget/blob/15612183ea529d7b21a82ee69e42831611eccfa7/AGENTS.md)
for the scope and review precedent.
