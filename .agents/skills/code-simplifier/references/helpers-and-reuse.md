# Helpers and reuse

Apply the [engineering standards](../../../../docs/engineering-standards.md#responsibilities-and-boundaries).
A one-use helper can clarify a meaningful stage. In the
[bounded attempt](../../../../apps/worker/src/ingestion/http.ts),
`createAttemptDeadline` gives interruption precedence and timer cleanup a
name and keeps that lifecycle together. Keeping the helper in the same
module also keeps its relationship to one attempt visible.

Review whether an extraction hides a decision the caller needs to understand.
For example, a general-purpose wrapper around target validation and dispatch
would hide the boundary between policy and I/O. Share logic when both callers
depend on the same rule. Leave similar expressions local when they serve
different invariants.
