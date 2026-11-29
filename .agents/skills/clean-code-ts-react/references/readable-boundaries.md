# Readable boundaries

Follow the [engineering standards](../../../../docs/engineering-standards.md#responsibilities-and-boundaries).
Use the existing schema and stable errors at a seam. The entry point accepts
untrusted data and does the parsing. The next layer receives the validated value.

For an adapter that accepts runtime configuration, keep validation at entry
and inject the effect called with the parsed value.

```ts
function checkHealth(env: NodeJS.ProcessEnv, checkDatabase: CheckDatabase) {
  const runtimeConfig = loadRuntimeConfig(env);
  return checkDatabase(runtimeConfig);
}
```

Keep the schema in its existing owner. Review what happens if parsing fails and
whether any effect can run before the boundary is satisfied. This example leaves
configuration failure with the entry point's existing error handling.
