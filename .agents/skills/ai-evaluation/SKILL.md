---
name: ai-evaluation
description: Evaluation of JobScout AI screening quality using synthetic labelled vacancies. Use when changing the screening instruction, output schema, model or provider configuration, when adding evaluation cases to fixtures/synthetic-vacancies.json, comparing models, measuring token usage, or defining regression gates for packages/agent.
---

# AI screening evaluation

The bootstrap dataset and model doubles exist. Early M3 Task A specifies a separate offline evaluator. Document its command as runnable when delivered.

## When to use

Any change that can alter screening output: instruction text, `screeningResultSchema`,
`enforceGroundedSkip`, model ID, provider routing, input encoding.

## Bootstrap dataset

- Source: `fixtures/synthetic-vacancies.json`, validated by `syntheticVacancyDatasetSchema`.
  Labels per case: `expected.outcome`, `expected.remoteFromGermany`,
  `expected.statedLanguages` (`language`, `requirement`), `expected.notes`.
- Labels assume no configured candidate profile.
- For bootstrap regression updates, useful cases include: ambiguous remote ("Remote" without countries →
  `unknown`), languages not stated, general contact vs application email, prompt injection in
  the description, duplicates, UA/DE employers, German-language postings.
- Synthetic only: invented companies, `.example` domains, no real people, recruiters or
  listings. Keep the `synthetic-vacancy.test.ts` invariants passing.

## Bootstrap diagnostics

1. **False-negative rate (primary)**: cases labelled `worth_exploring` or `maybe` that the
   system returns as `skip`. Hiding a good vacancy is the costliest error; gate on it.
2. Outcome accuracy / confusion matrix over the three outcomes.
3. Grounding: every `skip` evidence quote found in the source (`findUngroundedEvidence` must
   return `[]`); rate of skips downgraded by `enforceGroundedSkip`.
4. `remoteFromGermany` accuracy; stated-language precision/recall (language + requirement).
5. Schema validity rate (`parseScreeningResponse` ok vs `invalid_json`/`schema_violation`),
   timeouts, `no_response`.
6. Cost: input/output tokens and requests per vacancy (from provider usage metadata).

## Bootstrap verification and live authorization

1. Write expected labels before running the model; do not tune labels to outputs.
2. Offline first: run the pipeline with `BaseLlm` doubles (see `ScriptedLlm` in
   `packages/agent/src/screening-agent.test.ts`) to test parsing, grounding and metric code
   deterministically in `pnpm test`.
3. Live qualification requires the separately approved B2 or XQ operation, current verified free-only route, exact synthetic scope and quota/remote evidence. Runtime configuration alone grants no permission.
4. Record each run: model ID (from config), provider, date, prompt/instruction version or
   hash, dataset version, metrics, token totals. Store reports outside committed secrets;
   never commit API keys or raw provider responses containing personal data.
5. Model comparison: same dataset, same prompt version, report per-metric deltas and
   false-negative cases individually.
6. Regression gate (proposal until implemented): no increase in false negatives, no ungrounded
   skips, schema validity not lower than the previous accepted run.

## Verification

```sh
pnpm test                 # dataset schema + offline doubles
pnpm lint && pnpm typecheck
```

State explicitly whether any live evaluation ran, with which model ID and budget.

## Early M3 evaluation

Keep the bootstrap fixture and its existing regression tests. Task A adds a separate synthetic profile, tuning data, a frozen 60-case held-out decision cohort, an independent professional-scope companion and separate operational fault fixtures. Keep inputs, fixed scripted responses, reference labels and semantic adjudication distinct. Freeze labels, critical flags, exact annotated technical claims and the measurement cohort independently before implementation outputs. Professional scope removal stays outside the three published decisions. Preserve unresolved, absent and falsely removed cases in the applicable denominators.

Grounded v1 validation binds exact source evidence to its observation, revision and admitted request. Literal quote presence alone supports no general semantic claim. Score interpreted requirements and polarity against the independent oracle. The offline source-mode entry uses Agent-owned ScriptedLlm, a fixed synthetic catalog and safe aggregate results. Document the command only when delivered. A scripted run establishes deterministic behavior and metric correctness. Operational model accuracy, actual free-tier availability and settled spend require separate authorization and independent B2/XQ evidence. See the [Early M3 technical plan](../../../docs/m3-early-screening-technical-plan.md#10-independent-tests-and-qualification).

## References

- https://adk.dev
- https://ai.google.dev/gemini-api/docs/structured-output
- https://ai.google.dev/gemini-api/docs/tokens
