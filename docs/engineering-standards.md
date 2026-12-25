# Engineering standards

These rules bind JobScout engineering decisions, production code and new tests. Approved
requirements, accepted [architecture decisions](decisions/README.md) and [package boundaries](architecture.md)
govern behavior and design. Skills illustrate how to apply the rules.

## Responsibilities and boundaries

Optimize for the next reader. Name concepts with the product vocabulary, include units for quantities, and give public contracts clear inputs, outcomes and invariants. Use strict TypeScript, ESM and `erasableSyntaxOnly` and validate external values with Zod. Reuse current domain rules and public package exports before creating new boundaries.

Give each module one cohesive semantic responsibility and one primary reason to change.
Keep related functions and helpers together. Separate policies, effects, dependencies,
lifecycles or test boundaries when they change independently. Favor high cohesion and low
coupling. Use responsibility to choose boundaries. File length, function length and nesting
depth have no quotas. Keep small collaborators together when they express one concept.

Apply SOLID, GRASP (Information Expert, Low Coupling, High Cohesion, Protected
Variations) and GoF pragmatically, use KISS for control flow, apply DRY to shared
knowledge and let YAGNI keep speculative infrastructure out. Prefer composition and
existing domain rules, schemas and contracts. Extract a helper or abstraction when it
improves clarity, enforces correctness, creates a useful test seam, centralizes shared
knowledge or supports an approved extension. A single-use helper can meet those
conditions. Local duplication is acceptable when the concepts change independently.

Implement current requirements and keep compatible boundaries for concrete approved
extensions. Defer downstream behavior until its own approval. Keep policy independent of
HTTP, ADK and storage. Inject effects such as clocks, providers, requests and persistence
at seams that match their lifecycles. Parse external data at the boundary and pass typed
values inward through the existing dependency direction and public package exports.

T1a's [HTTP decomposition](https://github.com/strakhovdenya/job-scout/commit/436de714e394b856db9fb957cf3095d70354d72b)
illustrates these boundaries in [Worker ingestion](../apps/worker/src/ingestion).

| Module                     | Responsibility and reason to change                              |
| -------------------------- | ---------------------------------------------------------------- |
| `http.ts`                  | Public facade and one bounded attempt, including effect ordering |
| `http-contracts.ts`        | Transport types and the shape of the injected I/O seams          |
| `http-target.ts`           | Destination policy and resolved address classification           |
| `http-response-headers.ts` | Response header interpretation, including body limits and retry  |
| `node-https-dispatch.ts`   | Node HTTPS transport, stream adaptation and cleanup              |

### Complexity justification — KISS and YAGNI

Prefer the simplest solution that fully satisfies the approved requirements, preserves correctness, security and reliability, and supports the actual product use case.

Every nontrivial mechanism, abstraction, constraint, validation rule and test infrastructure component must justify its complexity:

1. What concrete JobScout problem does this mechanism solve?
2. What would actually break or become materially worse if it were removed?
3. Can the same required quality be achieved with a substantially simpler solution?
4. Are we solving a hypothetical future problem instead of the current one?
5. Is the cost of implementation, testing and maintenance proportionate to the practical benefit?

Mathematical correctness, theoretical completeness, generalized applicability and architectural elegance alone do not justify additional complexity.

Prefer concrete solutions over speculative generalization, sequential execution over unnecessary concurrency, and focused behavioral tests over universal testing infrastructure.

Prefer behavioral diversity over repeated equivalent test scenarios. Introduce abstractions only for actual responsibilities, demonstrated variation or meaningful shared knowledge.

If removing a mechanism has no material impact on approved requirements, correctness, security, reliability or practical product quality, prefer removing it.

Do not weaken approved requirements or modify frozen tests without explicit owner approval.

Apply this review proportionately. Do not introduce additional ceremonies, mandatory standalone reports, numerical complexity thresholds or speculative abstractions merely to demonstrate compliance.

## Readability and control flow

Clarity outranks brevity, generation speed, line count, diff size and token cost. Use
intention-revealing names, meaningful intermediate values, logical whitespace and a
consistent level of abstraction. Comments explain non-obvious decisions, invariants and
effect ordering. Code and types should explain routine operations.

Use braces and multiline bodies for control flow. Use explicit branches for validation,
authorization, security, errors and state transitions. A simple pure-value ternary is
allowed. Nested ternaries, compressed error handling and multiple statements on one line
are prohibited. ESLint checks braces and nested conditional expressions. Prettier checks
multiline block and statement layout where supported. Review still checks meaning and
readability.

Before:

```ts
if (!isAllowed) throw new Error('Not allowed');
const label = isReady ? (hasWarning ? 'Review' : 'Ready') : 'Waiting';
```

After:

```ts
if (!isAllowed) {
  throw new Error('Not allowed');
}

let label = 'Waiting';
if (isReady) {
  label = hasWarning ? 'Review' : 'Ready';
}
```

Use the checked-in formatter for two spaces, ordinary single-quoted strings, semicolons,
trailing commas, LF and an 80-column print width for JavaScript and TypeScript, including
JSX and TSX. Keep double quotes for JSX attributes and the 100-column default for
non-code. [Development](development.md#enforcement-and-ci) governs the exact legacy test
exceptions and how to review them.

## Effects, errors and tests

Make asynchronous completion and failure explicit. Preserve inputs when ownership is shared, make state transitions predictable, and design retryable effects to be idempotent. Choose arrays for small ordered sequences, maps for repeated keyed lookup, and sets for membership or deduplication. Measure first before choosing heavier structures or applying V8 hot-path optimizations (such as consistent object shapes and monomorphic call sites), and only optimize against a concrete measured bottleneck and numeric target (latency, memory, or I/O count). Keep queues, concurrency, timeouts, retries and provider spend bounded. Pass cancellation to the underlying operation where supported and release resources on success and failure.

Classify expected operational errors separately from programming defects. Preserve causes internally and use stable, non-sensitive client-facing errors. Log useful operation and outcome fields, avoid duplicate logs and redact secrets, full prompts and identifying text. Prefer deterministic tests at meaningful boundaries with injected I/O and clocks. Reproduce one important failure per regression test. See [development](development.md) for the checks and [skills inventory](skills-inventory.md) for deeper implementation examples.

Derive independent tests from approved observable behavior. Assert public outcomes and invariants through real variation points and use synthetic fixtures. Separate failure to load a planned contract from a test that reaches behavior and demonstrates the gap. Keep supplementary tests discoverable alongside the protected set. Follow the [two-session workflow and test strategy](development.md#independent-test-first-sessions).

Behavior-preserving refactors retain outputs, errors, effect order, cancellation,
cleanup, public contracts and architectural boundaries. Review test readability before
freezing and implementation readability after GREEN. Keep protected artifacts byte-for-byte.
