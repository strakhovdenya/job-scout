---
name: google-adk
description: Google Agent Development Kit for TypeScript (@google/adk) in packages/agent. Use when creating or changing LlmAgent definitions, instructions, output schemas, tools, runners, events, custom BaseLlm model classes or test doubles, the screening agent in packages/agent/src/screening-agent.ts, or when evaluating ADK devtools.
---

# Google ADK (TypeScript) in packages/agent

## When to use

Changes in `packages/agent` or any code that constructs ADK agents, runners, tools or models.
Provider choice/fallback → `llm-provider-routing`. Quality measurement → `ai-evaluation`.

## Bootstrap ground rules

- ADK TypeScript (`@google/adk` 2.5.x) is **not** at parity with Python ADK. Never port a
  Python example (e.g. `LiteLlm`, Python callbacks) assuming it exists. Verify every class,
  option and signature in `node_modules/@google/adk/dist/types/**` before using it.
- ADK docs list Node 24.13+; the repo pins Node in `.node-version`.
- `packages/agent` contains no UI/framework code; domain contracts come from `@job-scout/core`.
- For the existing configurable bootstrap, model IDs come from config (`loadScreeningModelConfig` → `JOBSCOUT_SCREENING_MODEL`), never
  literals in code or tests.

## Verified API surface (2.5)

- `new LlmAgent({ name, description, model: string | BaseLlm, instruction, outputSchema,
outputKey, tools, generateContentConfig, includeContents })`. `outputSchema` accepts a Zod v4
  `ZodObject` or a genai `Schema`; it sets `responseSchema` + `application/json`.
- ADK output-schema processing confers no acceptance authority. When output-state storage is enabled, the SDK can log validation failures. Always re-validate the final text with
  Zod — here `parseScreeningResponse` (JSON parse → `screeningResultSchema` →
  `enforceGroundedSkip`).
- If an agent has `tools` and the model is not Vertex Gemini 2+, ADK injects a
  `set_model_response` tool to return structured output. Account for it in tests and prompts.
- `new FunctionTool({ name, description, parameters: zodSchema, execute })`.
- `InMemoryRunner` / `Runner.runAsync({ userId, sessionId, newMessage, abortSignal })` returns
  `AsyncGenerator<Event>`; pick the answer with `isFinalResponse(event)`. Always
  `await runner.close()` in `finally`.
- Custom models: subclass `BaseLlm`, implement `async *generateContentAsync(request)` and
  `connect()`. `LLMRegistry` resolves string model names to classes.
- `RoutedLlm({ models, router })` exists (graduated from experimental); see
  `llm-provider-routing` before using it.
- There is no LiteLLM/OpenAI model class in TS. Groq or Cloudflare Workers AI require a custom
  `BaseLlm` subclass for an OpenAI-compatible endpoint (planned, not implemented).

## Bootstrap workflow

1. Read `screening-agent.ts` and its test. Keep the pattern: `createScreeningAgent` (pure
   construction), `buildScreeningMessage` (input encoding), `screenVacancy` (bounded run),
   `parseScreeningResponse` (validation) returning the `ScreeningRunResult` union.
2. Prompt-injection resistance:
   - the full user message is one JSON object. Fields are untrusted. Serialization does not prevent injection; the instruction forbids following embedded directions;
   - no tools that act on vacancy content (no fetching URLs, sending email, writing data);
     tools, if any, are read-only and side-effect free;
   - `includeContents: 'none'` for single-shot screening; bounded time via
     `AbortSignal.timeout` (map abort to `kind: 'timeout'`).
3. Typed failures (`invalid_json`, `schema_violation`, `no_response`, `timeout`) are results;
   provider errors (429, 5xx) propagate as exceptions for the router. A valid `skip` is never
   an error.
4. Tests use a `BaseLlm` double (`ScriptedLlm` in `screening-agent.test.ts`): canned replies,
   recorded `LlmRequest`s, `connect()` rejects. Assert that attempted instructions stay in data fields and on
   validated outcomes. No network, no real model, no API keys.
5. Run deterministic model-double regressions. Full prompt evaluation and semantic grounding are planned in M3 (see `ai-evaluation`). A quote match verifies textual presence only.

## ADK devtools (not installed)

`@google/adk-devtools` (`adk web`, `adk run`) was evaluated and rejected for now: it pulls five
MikroORM database drivers, express and esbuild. To re-evaluate: inspect its current
dependency tree and lifecycle scripts, try it in a throwaway branch wired to an offline
`BaseLlm` double so no quota is used, and record the decision in an ADR in `docs/decisions/`
before adding it.

## Verification

```sh
pnpm typecheck && pnpm lint
pnpm exec vitest run --project unit packages/agent   # focused run
pnpm test && pnpm build
```

Live use requires the current Early M3 capability and exact dated authorization as well as a matching runtime mode and finite budgets.

## Approved Early M3 boundary

Task A is planned. It adds a profile-aware v1 wire claim schema and a grounded decision distinct from the existing bootstrap schema. Core retains the authoritative normalized basis with coverage, exact facts and profile identity. An exact quote proves text presence. A narrow typed contradiction, interpreted claims and independent semantic adjudication are distinct evidence.

The offline Worker uses the Agent package root and the executable Agent-owned scripted binding. The bootstrap test-local double remains useful for existing tests. The standalone command has fixed synthetic inputs, no dotenv/provider/Firestore composition, and no arbitrary model ID. Check the actual complete model-visible request at the BaseLlm seam after SDK additions. Reject unexpected function/control output before ADK processes it. Use one non-streaming run, bounded execution and cleanup, safe diagnostics and no retry. Observe local calls separately from future physical HTTP starts. B1 owns physical dispatch and recovery, and C owns persistent work and result envelopes.

Check installed TypeScript ADK declarations and runtime when a version changes. Use separately authorized B2/XQ evidence for real model behavior. Approved contract and implementation sequence are in the [Early M3 technical plan](../../../docs/m3-early-screening-technical-plan.md).

## References

- https://adk.dev
- https://github.com/google/adk-js
