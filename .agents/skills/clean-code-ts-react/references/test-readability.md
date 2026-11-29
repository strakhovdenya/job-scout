# Test readability

Follow the [engineering standards](../../../../docs/engineering-standards.md#effects-errors-and-tests).
Let the test name describe the observable outcome. Keep the input and the
distinguishing expectation in the scenario. A helper can set up an injected
dependency if it leaves the stimulus and result visible.

```ts
it('refuses a provider redirect without a second dispatch', async () => {
  const redirect = { status: 302, location: 'https://other.example/' };
  const dispatch = createRecordedDispatch(redirect);

  const result = await runAttemptWith(dispatch);

  expect(result).toMatchObject({ kind: 'failed', reason: 'redirect' });
  expect(dispatch.calls).toHaveLength(1);
});
```

The example groups related observations of a single refusal. In a real test,
use the approved response and disposition contract and a deterministic double
at the transport seam. Before freezing, check that a failure names the scenario
and cannot pass because unrelated setup failed.
