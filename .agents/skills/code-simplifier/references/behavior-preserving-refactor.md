# Behavior-preserving refactors

Apply the [engineering standards](../../../../docs/engineering-standards.md#effects-errors-and-tests).
Read callers and frozen tests before changing implementation structure.
For the bounded HTTP attempt, compare when the deadline starts and when
authorization is consulted. Check which failure reason wins if cancellation
and timeout race. Follow body consumption and resource cleanup along both
success and failure paths. A new helper must preserve these observations.

For a formatting and brace-only migration, compare the named paths against
the approved inventory. Inspect each added block for scope, attached
`else`, loop exit and the position of adjacent effects. Review tool and
runner configuration for changed behavior beyond the approved rules.
Run the relevant checks again and compare unfiltered test bytes with the
[frozen baseline](../../../../docs/test-baseline.md).
