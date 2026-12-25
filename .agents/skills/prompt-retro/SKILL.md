---
name: prompt-retro
description: Analyze completed tasks or saved prompt-versus-result pairs to identify scope drift, missing constraints and specification gaps, producing an actionable comparison table.
---

# Prompt Retro

Use this skill to run an introspection retrospective comparing how a task was specified against what the AI produced, so recurring gaps can be captured in [AGENTS.md](../../../AGENTS.md), templates or skills.

## Sources

Inspect either:

- Local experiment pairs stored under `.local/prompt-retro/` (gitignored; e.g., `weak-prompt/` vs `clear-spec/` with prompt, brief and resulting diff/output), or
- A recent conversation transcript, git diff, PR or handoff specified by the owner.

## Workflow

1. Read the original prompt/specification and the actual output (diff, test results, review findings).
2. Classify each outcome across five dimensions:
   - **Goal & scope alignment** (did the agent stay on target or drift?)
   - **Context & contracts** (were existing modules, inputs and compatibility versions cited?)
   - **Constraints & prohibitions** (were security, dependencies, runtimes and volume bounded?)
   - **Output format** (was the deliverable shape and diff size controlled?)
   - **Acceptance criteria** (were criteria measurable and self-verifiable?)
3. Present a concise Markdown table comparing cases, followed by at most 3 concrete, high-leverage proposals for updating rules, templates, skills or hooks.
4. Apply [Complexity justification](../../../docs/engineering-standards.md#complexity-justification--kiss-and-yagni): only recommend rule changes that prevent real, recurring failure modes. Do not edit repository files unless the owner approves the proposals.
