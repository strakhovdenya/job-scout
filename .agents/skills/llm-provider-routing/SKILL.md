---
name: llm-provider-routing
description: Approved Early M3 design for provider qualification, exact route admission, quota accounting, retries, remote uncertainty and conditional fallback.
---

# LLM provider routing (planned)

The bootstrap accepts a single model. Early M3 evaluation, routing and persistence are approved design. Use the [Early M3 plan](../../../docs/m3-early-screening-technical-plan.md), [ADR-004](../../../docs/decisions/004.md) and [ADR-005](../../../docs/decisions/005.md) for the canonical gates and task ownership.

- Groq GPT-OSS 20B is the first evaluation candidate. Cloudflare Workers AI is a potential alternate and Gemini is an additional candidate. Exact model IDs and current provider evidence come from an approved route configuration.
- B1 owns one adapter invocation per authorized physical attempt, exact scope, verified free-only enforcement, durable accounting, fixed fencing and ordinary synthetic continuation. A2 owns prospective model semantic policy. C adds live reuse and ordered routing. X/XQ are conditional and individually approved.
- Check permitted compatible results before selecting a route. A valid accepted result or safety refusal prevents repetition. Fallback requires a separately approved free route and verified exhaustion or proven pre-inference failure. The Worker can authorize one additional same-route attempt per durable opportunity for an eligible transient failure after local abandonment/fencing. An invalid completion remains explicitly unresolved.
- Reserve each physical attempt before start. Preserve conservative possible charges across restart, retry and shared credentials. Follow the plan’s scoped headroom policy, and close dispatch after known storage loss/reset until trustworthy allowance recovery. Local abort cannot certify provider cancellation.
- Use fake clocks, `BaseLlm` doubles, a controlled physical transport seam and an isolated Emulator for offline proofs. Real synthetic evaluation and real-source transfer are separately authorized. Keep credentials, raw prompts and raw responses out of diagnostics.
