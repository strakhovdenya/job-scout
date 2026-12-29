# Terraform infrastructure (M5 Phase 1 — worker + M4 Slice C — web)

This directory defines the Google Cloud infrastructure for the stateless production JobScout Cloud Run Job worker (`apps/worker`) and the private Cloud Run Service web inbox (`apps/web`), targeting a single European project (default `europe-west3`, configurable across European regions such as Tier 1 `europe-west1`).

Terraform requires `>= 1.17.0, < 2.0.0`. CI uses `1.17.2`. The `hashicorp/google` constraint is `~> 8.12`; `.terraform.lock.hcl` pins `8.12.0` and includes checksums for multiple platforms. Review constraint and lockfile changes together. The provider applies shared labels (`app`, `environment`, `managed-by`).

## Layout

| File                       | Responsibility                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `versions.tf`              | Terraform and `hashicorp/google` provider version constraints + opt-in `backend "gcs" {}`    |
| `backend.hcl.example`      | Placeholder GCS backend config (copy to gitignored `backend.hcl`; never commit real values)  |
| `providers.tf`             | Google provider configuration and default labels                                             |
| `variables.tf`             | Validated inputs (project, region, environment, web/worker images, allowlist, budgets, WIF)  |
| `apis.tf`                  | Eight required GCP APIs enabled with `disable_on_destroy = false`                            |
| `storage.tf`               | Artifact Registry `job-scout`, Firestore `(default)` Native, worker Secret Manager container |
| `iam.tf`                   | Least-privilege service accounts, resource-level bindings, and GitHub Actions WIF            |
| `worker.tf`                | Bounded Cloud Run Job `job-scout-worker` and paused daily Cloud Scheduler trigger            |
| `web.tf`                   | Scale-to-zero Cloud Run Service `job-scout-web` and auth Secret Manager containers           |
| `outputs.tf`               | Non-sensitive operational identifiers for CI and owner setup                                 |
| `terraform.tfvars.example` | Placeholder inputs (copy to gitignored `terraform.tfvars`; never commit real values)         |
| `tests/*.tftest.hcl`       | Offline `mock_provider "google" {}` tests covering validations, IAM, WIF, and Free-Tier caps |

## Implemented Phase 1 resources

- **APIs (`apis.tf`):** `run.googleapis.com`, `cloudscheduler.googleapis.com`, `firestore.googleapis.com`, `artifactregistry.googleapis.com`, `secretmanager.googleapis.com`, `iam.googleapis.com`, `iamcredentials.googleapis.com`, `logging.googleapis.com` (`disable_on_destroy = false`, `disable_dependent_services = false`).
- **Artifact Registry (`storage.tf`):** Docker repository `job-scout` in `var.region` with two cleanup policies: `delete-untagged` (`DELETE` where `tag_state = "UNTAGGED"`) and `keep-recent-versions` (`KEEP` latest `var.artifact_registry_keep_count`, default `2`, validated `1..5`).
- **Firestore Native (`storage.tf`):** `(default)` database in `var.region`, `type = "FIRESTORE_NATIVE"`, `delete_protection_state = "DELETE_PROTECTION_ENABLED"`. Zero composite indexes (matching Issue #70) and **no TTL policy** (TTL deletes are billed outside the free tier).
- **Secret Manager (`storage.tf`, `web.tf`):** secret containers `gemini-api-key`, `auth-secret`, `auth-google-id`, and `auth-google-secret` with automatic replication and **no secret version resources** (the owner populates the values out-of-band).
- **Service accounts and IAM (`iam.tf`):**
  - `job-scout-worker`: `roles/datastore.user`, `roles/logging.logWriter`, and resource-level `roles/secretmanager.secretAccessor` on `gemini-api-key`.
  - `job-scout-web`: `roles/datastore.user`, `roles/logging.logWriter`, and resource-level `roles/secretmanager.secretAccessor` on `auth-secret`, `auth-google-id`, and `auth-google-secret`.
  - `job-scout-scheduler`: resource-level `roles/run.invoker` on `job-scout-worker`.
  - `job-scout-ci`: repository-level `roles/artifactregistry.writer` on `job-scout`, `roles/run.developer`, `roles/iam.serviceAccountUser` on `job-scout-worker`, and `roles/iam.serviceAccountUser` on `job-scout-web`.
  - `allUsers`: granted `roles/run.invoker` **only** on Cloud Run Service `job-scout-web` so browsers can reach the app-layer Google OAuth flow without a paid Load Balancer/IAP. Zero `allUsers` bindings exist on Firestore, Secret Manager, or the worker.
  - GitHub Actions Workload Identity Pool (`github-actions`) and OIDC provider (`github-oidc`) restricted by `attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.ref == 'refs/heads/main'"`.
  - Zero static service account keys and zero primitive roles (`roles/owner`, `roles/editor`).
- **Cloud Run Job (`worker.tf`):** `job-scout-worker` with `task_count = 1`, `max_retries = 0`, `timeout = "2400s"`, `cpu = "1"`, `memory = "512Mi"`, Issue #70 runtime env vars (`JOBSCOUT_ENV=production`, `JOBSCOUT_PROVIDER_MODE=live_integration`, `GOOGLE_CLOUD_PROJECT`, `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN`, `JOBSCOUT_AI_MAX_TOKENS_PER_RUN`, `JOBSCOUT_WORKER_CONFIG_DOC`, `JOBSCOUT_WORKER_DEADLINE_MS`), `GEMINI_API_KEY` injected via `secret_key_ref` (`version = "latest"`), and `lifecycle.ignore_changes` on the container image so future `terraform apply` runs never revert CD-deployed digests.
- **Cloud Run Service (`web.tf`):** `job-scout-web` with `ingress = "INGRESS_TRAFFIC_ALL"`, `min_instance_count = 0`, `max_instance_count = 2`, `cpu = "1"`, `memory = "512Mi"`, request-based billing (`cpu_idle = true`), production runtime env vars (`JOBSCOUT_ENV=production`, `JOBSCOUT_PROVIDER_MODE=live_integration`, `GOOGLE_CLOUD_PROJECT`, `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN`, `JOBSCOUT_AI_MAX_TOKENS_PER_RUN`, `JOBSCOUT_ALLOWED_EMAIL`), auth secrets injected via `secret_key_ref` (`AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `version = "latest"`), and `lifecycle.ignore_changes` on the container image so future `terraform apply` runs never revert CD-deployed digests from [deploy-web.yml](../../.github/workflows/deploy-web.yml).
- **Cloud Scheduler (`worker.tf`):** `job-scout-worker-daily` defaulting to `0 7 * * *` (`Europe/Berlin`) and `paused = true`, sending an OAuth-authenticated `POST` to the Cloud Run Job `:run` endpoint as `job-scout-scheduler`.

## Free-Tier forecast and caveats

Snapshot retrieved `2026-12-25` from Google Cloud documentation:

- <https://cloud.google.com/free/docs/free-cloud-features>
- <https://cloud.google.com/run/pricing>
- <https://cloud.google.com/firestore/pricing>
- <https://cloud.google.com/artifact-registry/pricing>
- <https://cloud.google.com/secret-manager/pricing>
- <https://cloud.google.com/scheduler/pricing>

| Service           | Always Free allowance (snapshot)                              | Forecast (worker 1 daily run + single-owner web inbox)                                 |
| ----------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Cloud Run Jobs    | `180,000` vCPU-s/mo, `360,000` GiB-s/mo (Tier 1 value)        | `~900s × 1 vCPU × 0.5 GiB × 30` ≈ `27,000` vCPU-s (`~15%`), `13,500` GiB-s (`~3.8%`)   |
| Cloud Run Service | `2M` req/mo, `180,000` vCPU-s/mo, `360,000` GiB-s/mo (shared) | Scale to zero (`min = 0`, `max = 2`, `cpu_idle = true`); single owner `< 1,000` req/mo |
| Firestore Native  | `1 GiB` storage, `50k` reads/d, `20k` writes/d, `20k` del/d   | `< 1,000` worker reads/writes + bounded inbox reads (`<= 250` docs/load)               |
| Artifact Registry | `0.5 GiB/mo` storage                                          | Cleanup keeps latest `2` tagged images and deletes untagged                            |
| Secret Manager    | `6` active versions, `10,000` access ops/mo                   | `4` secrets (`gemini-api-key`, `auth-secret`, `auth-google-id`, `auth-google-secret`)  |
| Cloud Scheduler   | `3` jobs per billing account                                  | `1` job (`job-scout-worker-daily`), paused by default                                  |

Caveats:

- Free tiers, prices, and quotas can change and require a linked billing account; zero cost is never guaranteed.
- Cloud Run overage pricing differs by region tier: `europe-west3` (Frankfurt) is Tier 2 while `europe-west1` (Belgium) is Tier 1. Verify region tier and availability before applying.
- Billing budget alerts (deferred) notify only and do not cap spend.

## Offline verification

From this directory, run:

```sh
terraform fmt -check -recursive
terraform init -backend=false -input=false
terraform validate
terraform test
```

The tests use `mock_provider "google" {}` with no Google Cloud credentials and perform zero live cloud operations. CI runs the same commands (`.github/workflows/ci.yml`).

## Manual prerequisites before live `terraform apply`

Real provisioning, billing, API activation, remote backend setup, live planning, and apply operations require explicit owner authorization. Follow the step-by-step [M5 Phase 1 owner bootstrap runbook](../../docs/m5-phase1-bootstrap-runbook.md) for:

1. Creating the non-`demo-` GCP project, linking billing, and choosing `europe-west3` (Tier 2) vs `europe-west1` (Tier 1).
2. Creating the versioned, uniform-access GCS remote state bucket out-of-band and copying `backend.hcl.example` to gitignored `backend.hcl`.
3. Running a targeted apply for APIs and Artifact Registry, pushing the initial `apps/worker` image digest, and running the full `terraform apply`.
4. Adding the `gemini-api-key` secret version out-of-band and configuring GitHub repository variables for [deploy-worker.yml](../../.github/workflows/deploy-worker.yml).
5. Seeding `workerConfig/active`, verifying one manual execution and `workerRuns/<runId>`, and keeping `scheduler_paused = true` until verified.

## Deferred scope

- Logging exclusions, uptime/monitoring alert policies, and billing budget alerts (deferred until live provisioning).

See the [roadmap](../../docs/roadmap.md), [architecture](../../docs/architecture.md), and [architecture decisions](../../docs/decisions/README.md).
