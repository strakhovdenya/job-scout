# JobScout

**AI-powered job discovery and conservative preliminary screening platform built with TypeScript, Next.js, Google ADK, and Terraform-managed Google Cloud infrastructure.**

JobScout automates the noisy top of the job-search funnel for a Germany-based candidate: it ingests vacancies from permitted APIs and employer ATS boards, filters and deduplicates them, runs conservative AI screening (`worth_exploring`, `maybe`, or `skip`), and presents results in a private web inbox. The candidate stays in control and selects roles to forward to **JobFlow** (which owns deep matching, CV tailoring, and application documents).

---

## Executive Overview

### Why JobScout Exists

- **Signal over noise:** Continuously discovers and normalizes openings across multiple permitted sources without scraping restricted boards or bypassing access controls.
- **Conservative, evidence-backed AI screening:** Never guesses missing facts, recruiter contacts, or eligibility. A `skip` verdict requires explicit evidence; unknown constraints stay surfaced for human review.
- **Free-Tier-first cloud economics:** Designed from day one to stay within Google Cloud and Gemini Free Tier allowances—scale-to-zero web service, finite daily batch worker, zero Firestore composite indexes, no TTL delete charges, and bounded AI request/token budgets with zero automatic paid fallback.
- **Production-grade security:** Keyless GitHub Actions deployments via Workload Identity Federation (OIDC), four dedicated least-privilege GCP service accounts, out-of-band Secret Manager credentials, strict SSRF/TLS allowlists on outbound fetchers, and fail-closed runtime validation.

### Cloud Production Architecture

![JobScout — GCP Production Architecture](docs/assets/gcp-production-architecture.jpg)

### Key Capabilities Delivered

- **Multi-Source Ingestion & Pre-Filtering (`apps/worker`):** Permitted adapters for **Jobicy**, **Himalayas**, and curated **Greenhouse** employer ATS boards (`boards-api.greenhouse.io`), featuring a two-step `/departments` index → token-boundary-safe pre-filter → bounded detail fetch strategy, per-board/per-job fault isolation, and cross-source deduplication that prefers direct employer ATS links while preserving provenance (`alsoSeenOn`).
- **Rate-Limit-Aware AI Screening (`packages/agent`, `apps/worker`):** Google ADK TypeScript boundary and Gemini Decisions screening with sliding-window `RPM`/`TPM`/`RPD` pacing, bounded per-run request/token caps, graceful `SIGTERM` (`143`) lock release, and the simplified ADR-008 direct rank store in Firestore.
- **Private Web Inbox (`apps/web`):** Next.js 16 App Router + Material UI 9 interface protected by app-layer Google OAuth 2.0 with a single-email allowlist (`JOBSCOUT_ALLOWED_EMAIL`), vacancy detail drawer, filtering, and persistent human decisions.
- **Infrastructure as Code & Keyless CD (`infra/terraform`, `.github/workflows`):** Modular Terraform blueprint (`1.17+`, `hashicorp/google ~> 8.12`) validated offline with `mock_provider` tests, paired with immutable digest deployments (`deploy-web.yml`, `deploy-worker.yml`) via GitHub OIDC / WIF.
- **Engineering Discipline:** Strict ESM TypeScript monorepo with automated architecture boundary checks, deterministic offline unit tests, Firestore Emulator integration tests, and an independent Test-First (`Test Engineer` → `Implementation Engineer`) delivery workflow.

### Tech Stack at a Glance

| Layer            | Technologies                                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Frontend**     | Next.js 16 (App Router), React 19, Material UI 9, Emotion                                                              |
| **Backend**      | Node.js 24, TypeScript 6 (strict ESM), Zod 4                                                                           |
| **AI Screening** | Google ADK (`@google/adk`), Gemini Decisions API (Free Tier, rate-limited)                                             |
| **Data & Cloud** | Google Cloud Run (Service & Jobs), Cloud Scheduler, Firestore Native, Secret Manager, Artifact Registry, Cloud Logging |
| **IaC & CI/CD**  | Terraform 1.17+, GitHub Actions with Workload Identity Federation (OIDC), Docker                                       |
| **Quality**      | Vitest 5 (unit & Firestore Emulator integration), ESLint 9, Prettier 3, custom AST architecture linter                 |

---

## Technical Documentation

### Monorepo Architecture & Boundaries

JobScout is a `pnpm` workspace producing two independent Docker deployment artifacts (`apps/web` and `apps/worker`):

| Location                 | Responsibility                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `apps/web`               | Next.js App Router private inbox, Google OAuth 2.0 routes, decision API, `/api/health` (Cloud Run Service)      |
| `apps/worker`            | Finite Node.js batch worker: multi-source ingestion, pre-filtering, deduplication, AI screening (Cloud Run Job) |
| `packages/core`          | Pure domain rules, Zod contracts, runtime/worker config validation, screening & evidence schemas                |
| `packages/agent`         | Google ADK TypeScript boundary and Gemini Decisions client (depends only on `packages/core`)                    |
| `packages/firestore`     | Firestore Native server SDK repositories, direct rank store, worker state, guarded emulator seed/reset CLI      |
| `infra/local`            | Dockerized local Firestore Emulator configuration                                                               |
| `infra/terraform`        | Production GCP Terraform configuration (`apis`, `storage`, `iam`, `web`, `worker`) + offline mock tests         |
| `.github/workflows`      | CI (`ci.yml`) and keyless OIDC/WIF production deployments (`deploy-web.yml`, `deploy-worker.yml`)               |
| `.agents/skills`, `docs` | Engineering standards, ADRs, PRDs, technical plans, runbooks, and agent workflow skills                         |

**Enforced dependency rules (`pnpm lint:architecture`):**

- Apps consume shared packages exclusively through exported root entry points and never import each other.
- `packages/agent` and `packages/firestore` may depend only on `packages/core` among workspace packages.
- `packages/core` has zero UI, cloud SDK, or infrastructure dependencies.

### Local Development Quickstart

**Prerequisites:**

- Node.js pinned in [`.node-version`](.node-version) (`24.22.3`)
- Corepack (`pnpm@12.23.0`)
- Docker with Docker Compose

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm dev:infra      # Start local Firestore Emulator (Docker)
pnpm db:seed        # Seed synthetic demo data (loopback-guarded)
pnpm dev:web        # Build workspace packages and start Next.js dev server
```

- **Web app:** `http://localhost:3000` (health check at `/api/health`)
- **Firestore Emulator UI:** `http://127.0.0.1:4000`
- **Finite worker check:** `pnpm worker:run`
- **Stop local infra:** `pnpm dev:stop`

**Environment safety:** `JOBSCOUT_ENV` (`local` | `test` | `production`) and `JOBSCOUT_PROVIDER_MODE` (`offline` | `live_integration`) are validated at startup with Zod. Local and test environments default to `offline` mode against `demo-*` emulator projects with loopback-verified seed/reset. Production fails closed if emulator hosts, `demo-` project IDs, or mock auth flags are present. See [Local Development Guide](docs/local-development.md) for full configuration details.

### Verification & Quality Gates

Run the full verification suite locally before opening a PR:

```sh
pnpm check             # Prettier, ESLint (--max-warnings=0), architecture & skill checks, typecheck, Vitest unit tests
pnpm build             # Compile workspace packages (ESM) and Next.js production standalone build
pnpm test:integration  # Run Firestore Emulator integration tests (requires pnpm dev:infra)
```

Offline Terraform verification (zero GCP credentials or live cloud calls):

```sh
cd infra/terraform
terraform fmt -check -recursive
terraform init -backend=false -input=false
terraform validate
terraform test
```

### Cloud Deployment & Operations

- **Infrastructure:** Provisioned from [`infra/terraform`](infra/terraform/README.md) into a single European GCP project (default `europe-west3`, configurable to Tier 1 `europe-west1`). Secret values (`gemini-api-key`, `auth-secret`, `auth-google-id`, `auth-google-secret`) and curated `workerConfig/active` documents are populated out-of-band and never committed to Git.
- **CI/CD:** [`.github/workflows/deploy-web.yml`](.github/workflows/deploy-web.yml) and [`.github/workflows/deploy-worker.yml`](.github/workflows/deploy-worker.yml) run on `workflow_dispatch` from `refs/heads/main`, authenticate via Workload Identity Federation (`github-actions` / `github-oidc`), build and push Docker images to Artifact Registry, and deploy immutable image digests to Cloud Run.
- **Bootstrap:** Follow the step-by-step [M5 Phase 1 Bootstrap Runbook](docs/m5-phase1-bootstrap-runbook.md) for initial project setup, remote GCS state configuration, and first manual worker verification before unpausing `job-scout-worker-daily`.

### Documentation & Governance

- **Architecture & Decisions:** [Architecture](docs/architecture.md) · [ADRs](docs/decisions/README.md) · [ADR-008 Direct Ranking](docs/decisions/008.md)
- **Product & Planning:** [Product Vision](docs/product-vision.md) · [Roadmap](docs/roadmap.md) · [UI/UX Plan](docs/ui-ux.md)
- **Engineering Workflow:** [AGENTS.md](AGENTS.md) · [Engineering Standards](docs/engineering-standards.md) · [Development Workflow](docs/development.md) · [Skill Inventory](docs/skills-inventory.md)
- **Operations:** [Local Development](docs/local-development.md) · [Terraform README](infra/terraform/README.md) · [GCP Bootstrap Runbook](docs/m5-phase1-bootstrap-runbook.md)
