---
name: ai-code-review
description: Strict read-only review for AI-generated code covering pre-diff gates, type/lint bypasses, invariants, generic naming, plausible-nonsense edge cases, and non-blocking informative notes.
---

# AI Code Review

Apply strict review criteria tailored to AI-generated changes. Keep this review read-only unless asked to implement fixes.

**Priority:** Apply maximum strictness to critical areas: money, billing, cost, and free-tier budgets; security and secrets; performance; and critical system failures.

## Block 1. Pre-diff Gate (Checks BEFORE analyzing the diff)

If any item below is missing, raise a **Red Flag** and mark the code review as incomplete:

1. **Local test execution:** Verify locally (by running relevant tests or inspecting recent local run outputs/logs) that tests actually ran and cover the new or changed code.
2. **Contract existence:** Verify that inputs, outputs, and forbidden states are explicitly documented in the task/Issue, TypeScript types, Zod schemas, or code comments.
3. **Change summary report:** Produce a concise summary of what changed in behavior and architecture — affected modules, files, key functions, and why the changes were made.

## Block 2. Quick diff check ("90-second checklist") — Red Flags

Check the diff and report any violation as a **Red Flag**:

- **Type manipulations and linter bypasses:** Any casts (`as`, non-null `!`, `any`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, etc.) without an explicit explanation.
- **Test adequacy:** Whether tests actually verify the stated contract and whether important scenarios or failure paths are missing.
- **Invariants:** Whether immutable business rules and forbidden field combinations are preserved (for example, matching totals, grounded skip evidence, or preserving unknown eligibility).
- **Generic names:** Identifiers such as `data`, `result`, or `item` (except obvious list rendering) as a signal that the code was written without domain understanding.

## Block 3. Deep check ("plausible nonsense" and edge cases) — Red Flags

Inspect the implementation closely and report issues as **Red Flags**:

- **Real logic and edge cases:** Does the implementation match real requirements (for example, jitter in retries, leading/trailing order in debounce, boundary dates, zeros, empty arrays, or nullish values)?
- **Suspiciously "magical" calls:** Third-party library methods that look overly convenient without test coverage or strict typing confirming their actual behavior.
- **Fake error handling (swallowing errors):** `catch` blocks that only log an error and return `null`, `undefined`, or an empty value without an explicit comment explaining why that fallback is safe.

## Block 4. Informative analysis (DO NOT block review)

Never mark the items below as **Red Flags** or require mandatory changes. Place any remarks in a separate **Informative / Optional** section as ideas for the future:

- Code style that already passes the linter and formatter.
- Subjective preferences ("could have been written differently") without a proven correctness or performance issue.
- Subjective readability (exception: inconsistency with the rest of the codebase is valid when supported by a concrete reference to an example in the project).
- Implementation nuances of complex code covered by reliable tests (exception: money/cost, security, and performance).
- Detailed comments documenting contracts and system constraints (do not ask to remove them as "redundant").

## Reporting format

Return findings separated into:

1. **Change overview** (modules, files, key functions, behavioral/architectural summary).
2. **Pre-diff status** (`tests executed: yes/no`, `contract documented: yes/no`, with brief evidence).
3. **Red Flags** (`file:line` — category — concrete issue and fix; note critical-zone strictness when applicable).
4. **Informative (Optional, non-blocking)** (future ideas and codebase-consistency notes with references).
