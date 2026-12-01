---
name: llm-provider-routing
description: Approved Early M3 design for provider qualification, exact route admission, quota accounting, retries, remote uncertainty and conditional fallback.
---

# LLM provider routing (planned)

The bootstrap accepts a single model. Early M3 evaluation, routing and persistence are approved design. Use the [Early M3 plan](../../../docs/m3-early-screening-technical-plan.md), [ADR-004](../../../docs/decisions/004.md) and [ADR-005](../../../docs/decisions/005.md) for the canonical gates and task ownership.

- Groq GPT-OSS 20B is the first evaluation candidate. Cloudflare Workers AI is a potential alternate and Gemini is an additional candidate. Exact model IDs and current provider evidence come from an approved route configuration.
- B1 owns a single non-streaming physical request, durable reservation, exact route/scope, verified free-only enforcement, renewal and independent recovery evidence for synthetic evaluation. C adds live-record reuse and ordered routing. X/XQ are conditional and individually approved.
- Check permitted compatible results before selecting a route. A completed valid result or safety refusal ends that route. Fallback requires a separately approved free route and verified exhaustion or a failure known to be before inference. Unknown remote state retains a shared hold. An invalid completion is an explicit unresolved quality disposition and confers no fallback authorization.
- Reserve each physical attempt before start. Bound requests, time and bytes, preserve individual metered dimensions, and reconcile conservative usage across credentials sharing a scope. Require independently fresh headroom and no uncertain remote work on owner change. Apply the plan’s four recovery states and keep the route disabled when evidence is insufficient.
- Use fake clocks, `BaseLlm` doubles, a controlled physical transport seam and an isolated Emulator for offline proofs. Real synthetic evaluation and real-source transfer are separately authorized. Keep credentials, raw prompts and raw responses out of diagnostics.
