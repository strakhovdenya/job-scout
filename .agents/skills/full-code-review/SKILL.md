---
name: full-code-review
description: Orchestrate a two-stage read-only code review combining code-review and ai-code-review into one structured report with Red Flags, Pre-diff status, informative notes, and verdict.
---

# Full Code Review

Run a sequential, two-stage read-only review and combine both outputs into a single structured report.

## Workflow

### Step 1: Standard code review

Apply [code-review](../code-review/SKILL.md) to the actual diff against its base and approved scope.
Focus on bugs, resource leaks, security risks (route sensitive changes to [security-review](../security-review/SKILL.md)), logic errors, regressions, test quality, and JobScout architectural boundaries.

### Step 2: AI code review

Apply [ai-code-review](../ai-code-review/SKILL.md) to the same scope:

- Enforce the Pre-diff Gate (local test execution, documented contract, change summary).
- Run the 90-second checklist (type/lint bypasses, test adequacy, invariants, generic names).
- Run the deep "plausible nonsense" check (edge cases, unverified library calls, swallowed errors).
- Keep non-blocking suggestions strictly inside the informative section.

### Step 3: Merge into one report

Deduplicate overlapping findings (keep the most specific `file:line`, trigger, impact, and fix). Preserve the distinction between blocking **Red Flags** and non-blocking **Informative** notes. Do not modify code unless asked.

## Final report format

Use this exact structure (translate headings to match the user's language when requested):

1. **Change overview** — architecture impact, affected modules, files, key functions, and summary of why the changes were made.
2. **Pre-diff status**
   - Tests executed locally: `yes` / `no` (with brief evidence or missing gap).
   - Contract documented: `yes` / `no` (where it lives or what is missing).
3. **🔴 Red Flags (Must fix)** — merged blocking findings from `code-review` and `ai-code-review`, each with `file:line`, source (`code-review` / `ai-code-review`), impact, and concrete fix. Include any failed Pre-diff Gate items here.
4. **ℹ️ Informative (Optional, does not block commit)** — style, readability, and future improvement ideas that do not block the commit.
5. **Verdict:** `Ready to commit` (no Red Flags and Pre-diff Gate passed) / `Changes required` (any Red Flag present or Pre-diff Gate incomplete).
