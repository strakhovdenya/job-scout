# Module cohesion

Use the [engineering standards](../../../../docs/engineering-standards.md#responsibilities-and-boundaries)
to identify changes that should travel together. In T1a, adding a new recognized
response header belongs with interpreting the other response headers. Changing the
Node socket implementation belongs with the Node HTTPS adapter. The attempt's
authorization, cancellation and cleanup order remain visible in the facade.

For example, a proposal to move address classification into the dispatch callback
would couple the target policy to a transport effect. The current boundary lets
the attempt validate the resolved target before dispatch and lets the adapter
focus on the approved connection. Keep address and hostname helpers alongside
the [target policy](../../../../apps/worker/src/ingestion/http-target.ts).

When two checks happen to look alike, ask whether a requirement would change
both at once. A transport timeout and an import check have different contracts
even if they both return early. A shared representation of an attempt result can
belong to the transport contracts because callers depend on the same definition.
