# Architecture

JobScout uses one pnpm workspace with two deployment artifacts. Next.js App Router serves the shell and HTTP health route. The Worker validates configuration, checks Firestore reachability with a deadline, terminates the client, and exits. The separate Worker ingestion CLI supports bounded Jobicy fixture preview and a persistent fixture pass with fenced Firestore receipts and recovery. The Agent bootstrap exercises a single-vacancy screening contract with a scripted double. Real model and source composition remain planned.

```mermaid
flowchart LR
  subgraph Current
    Web[Next.js and Material UI shell]
    Worker[Finite Node.js Worker]
    C[Core Zod contracts]
    F[Firestore server adapter]
    A[ADK TypeScript boundary]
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

The singleton `ranking-v1` branch runs with controlled synthetic effects through the durable evaluation CLI. Core renders the validated profile and projects the normalized vacancy, Agent verifies the first stock ADK capture and owns the exact guarded HTTPS request, and Firestore keeps the immutable input, attempt journal, existing quota authority and fenced settlement. Worker checks current applicability for dispatch, publication and compatible reuse, and records the physical receipt and structural observation independently of the accepted rank. Independent qualification scoring consumes the trace and separately supplied adjudication. C, M and L supply offline source binding, report and composition. J supplies status before L. Independent qualification Q and L precede D and initial activation. S/K retain deferred source-specific physical lifecycle. [Revision 7 PRD](m3-early-ranking-prd.md) · [Technical plan](m3-early-ranking-technical-plan.md) · [Local ranking entry](local-development.md#controlled-offline-early-m3-singleton-ranking)

The implemented v1–v3 categorical paths, including B1 transport, V3-A compact contracts and V3-B group execution, and the merged B2 reservation foundation retain their original semantics. See the [historical revision 6 plan](https://github.com/strakhovdenya/job-scout/blob/388087089acb46b37afd032fc1029962a0dad201/docs/m3-early-screening-technical-plan.md). Ranking implementation and qualification are pending.
