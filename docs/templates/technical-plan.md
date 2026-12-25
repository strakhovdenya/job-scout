# Technical plan: <feature>

- **Approved PRD:** <link and revision>
- **Status:** Draft | Approved (owner and revision)
- **Date:** <date>

## Existing architecture and affected modules

Cite current code, tests and ADRs. Trace dependencies and identify contract owners and stable variation boundaries.

## Contracts, data and state

Describe schemas, contract versions and compatibility references, concrete input/output examples and sources, persistence and indexes, state transitions, API and UI flows, and rollout where relevant.

## Reliability, security and resource use

Explain validation, path/input safety, error behavior, concurrency, cancellation, idempotency, IAM, rate limits, budget controls, measurable resource bounds, priority trade-offs, explicit prohibitions (what must not be added or altered), infrastructure and data protection. State risks and recovery paths with owners.

## Implementation phases

### Phase 1: <name>

- **Goal and affects:** <deliverable and files/modules>
- **Dependencies:** <prerequisite and status>
- **Tasks:** <ordered independently testable steps>
- **Tests and documentation:** <public contracts and observable scenarios for independent tests, expected evidence and changed references>
- **Done when:** <literal PRD criterion or stable ID plus observable evidence>

Repeat per phase. Use vertical slices when they can exercise the full path. Explain any integration branch recommendation.

## Traceability and unresolved decisions

Map every PRD criterion to a phase, task and evidence type. Record materially simpler alternatives
considered, significant complexity rejected and the practical justification for retained complexity.
A brief statement is sufficient when there are no material complexity concerns. Identify decisions
requiring ADRs or owner review.
