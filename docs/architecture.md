# Architecture

JobScout uses one pnpm workspace with two deployment artifacts. Next.js App Router serves the shell and HTTP health route. The Worker validates configuration, checks Firestore reachability with a deadline, terminates the client, and exits. The separate Worker ingestion CLI supports bounded Jobicy fixture preview and a persistent fixture pass with fenced Firestore receipts and recovery. The Agent bootstrap exercises a single-vacancy screening contract with a scripted double. Real model and source composition remain planned.

```mermaid
flowchart LR
  subgraph Current
    Web[Next.js and Material UI shell]
    Worker[Finite Node.js Worker]
    C[Core Zod contracts]
    F[Firestore server adapter]
    A[Agent provider boundary]
    E[Local Firestore Emulator]
    D[Deterministic model double]
    Web --> C
    Worker --> C
    Worker --> F
    F --> C
    A --> C
    F --> E
    A --> D
  end
  subgraph Planned
    Run[Cloud Run Service and Jobs]
    Scheduler[Cloud Scheduler]
    DB[Firestore Standard Native Mode]
    API[Permitted vacancy APIs and feeds]
    Models[Configured AI providers]
    JobFlow[JobFlow export]
  end
  Run -. hosts .-> Web
  Run -. hosts .-> Worker
  Scheduler -. triggers .-> Run
  Worker -. authorized source composition .-> API
  Worker -. screening .-> A
  F -. production .-> DB
  A -. model adapter .-> Models
  Web -. human export .-> JobFlow
```

Apps may use shared packages only through exported root entry points and may not import each other's modules. Agent and Firestore depend only on Core among workspace packages. Core contains domain rules and Zod schemas, with no infrastructure or UI SDKs. Source-mode Node and Vitest consume TypeScript entry points, and production builds consume compiled ESM. TypeScript resolves intra-module imports using the layer tsconfig, including the Web's `@/` alias and NodeNext package resolution. The architecture check inspects source import/export expressions, literal dynamic imports, type imports, and reference directives under the five `src` roots. Cycles include type links. Framework configuration, generated files, deployment artifacts, and dependency internals are outside this source graph. The package-manager and build checks independently exercise exports and manifests.

All runtime entry points validate the environment. Local and test use synthetic projects and Firestore Emulator, with loopback required for seed and reset. Production rejects emulator settings, mock auth/providers, and demo IDs. Use server-only data and configuration, validate external boundaries and treat vacancy descriptions and model results as untrusted. See [local development](local-development.md) and [decisions](decisions/README.md).

The planned Cloud Run deployment uses one initial production project, distinct least-privilege service identities, Secret Manager and WIF. Select the region and verify quotas, availability and billing before provisioning. Jobs have finite work and durable pending state. Idle services can scale to zero.

## Approved Early M3 design

The first useful release is one finite manual private Jobicy session with a qualified free model and actual owner profile, durable per-item results and one complete historical Markdown report. Ordinary documented Jobicy work uses standing source settings after initial owner activation. Feed cooldown can skip fetching without suppressing eligible stored processing.

The prospective primary ranking route is Gemini Decision 2 Variant B. Core reuses the minimized renderer and owns Gemini contracts. Agent sends one exact guarded Decisions REST request for one vacancy and five typed questions. Worker owns provider admission, bounded continuation and compatible reuse. Firestore keeps the immutable input, compact observations, attempt journal, existing quota authority and fenced settlement. The private report presents independent advisory observations beside authoritative facts and the complete available description. The Gemini route carries its own compatibility and allowance scope.

Issue #41 shipped controlled synthetic GPT-OSS `ranking-v1` through the durable evaluation CLI. Preserve that ADK execution, categorical v1–v3 paths, historical evaluators, receipts and frozen evidence. The offline Gemini singleton precedes the successor to paused #43 for C, then M and L. J (#10) supplies status for L. Separately authorized exact-route Q and L precede D and explicit activation. S/K retain deferred source-specific physical lifecycle. [Revision 8 PRD](m3-early-ranking-prd.md) · [Technical plan](m3-early-ranking-technical-plan.md) · [Historical local ranking entry](local-development.md#controlled-offline-early-m3-singleton-ranking)
