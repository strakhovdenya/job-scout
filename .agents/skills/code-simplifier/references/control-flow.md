# Explicit control flow

Apply the [engineering standards](../../../../docs/engineering-standards.md#readability-and-control-flow).
Make guard outcomes and whether an effect runs easy to trace. The following
schematic example retains distinct failure reasons before dispatch.

```ts
if (signal.aborted) {
  return notDispatched('cancelled');
}

if (!isApprovedTarget(target)) {
  return notDispatched('invalid_target');
}

return dispatch(target, signal);
```

A simple value selection such as `isAvailable ? 'Ready' : 'Waiting'` keeps
both outcomes visible. Use a named intermediate value or an explicit branch
if conditions nest or decide whether effects happen. Preserve evaluation
order and short-circuiting when rewriting the original expression.
