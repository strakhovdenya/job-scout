# Test Engineer handoff — M4 Slice C (`apps/web` Cloud Run Service Terraform + manual WIF `deploy-web.yml`)

## Approved scope and Git references

- **Approved PRD:** `docs/m4-job-inbox-prd.md` (`AC-M4-5`, Non-functional requirements, Technical constraints), approved by owner on 2026-12-29.
- **Base branch and full SHA:** `main` @ `c97361e94065d0697623dc9c55e5ea6dc64e9782` (after PR #79, M4 Slice B).
- **Task branch:** `test/m4-slice-c-web-terraform-cd`
- **Published frozen test baseline full SHA:** `1f9015119dbd07c9f28098014ea8e84363f8b1ba` (`test(infra): add offline Terraform and CD contract tests for M4 Slice C`; pushed to `origin/test/m4-slice-c-web-terraform-cd`, no PR created).

## Protected files

Each repository-relative path below belongs to the frozen test baseline at `1f9015119dbd07c9f28098014ea8e84363f8b1ba` and must not be weakened or altered in Session 2 without explicit owner approval:

- `infra/terraform/tests/web_infra.tftest.hcl` (new; 10 offline `mock_provider "google" {}` runs)
- `scripts/deploy-web-workflow.test.ts` (new; 4 offline Vitest static contract tests covering `.github/workflows/deploy-web.yml` and Terraform negative-absence security invariants)

No production Terraform files (`web.tf`, `iam.tf`, `variables.tf`, `outputs.tf`, `worker.tf`), no workflow files (`.github/workflows/deploy-web.yml`), no existing frozen tests (`infra/terraform/tests/variables.tftest.hcl`, `infra/terraform/tests/worker_infra.tftest.hcl`), and nothing under `apps/` or `packages/` were modified in Session 1.

## Acceptance criteria and RED evidence

All offline Terraform checks were executed in a clean CI-mirror directory (tracked `.tf`, `.terraform.lock.hcl`, and `tests/*.tftest.hcl` only, excluding local gitignored `terraform.tfvars` and `.terraform` state) using `hashicorp/terraform:1.17.2` (matching `.github/workflows/ci.yml`) with zero GCP credentials and zero live cloud calls:

- `terraform fmt -check -recursive` — **passed** (exit `0`)
- `terraform init -backend=false -input=false` — **passed** (exit `0`, reused locked `hashicorp/google v8.12.0`)
- `terraform validate` — **passed** (exit `0`, `Success! The configuration is valid.`)
- `terraform test` — **expected RED** (exit `1`, `Failure! 32 passed, 1 failed, 9 skipped.`)

| Criterion             | Protected test file and exact test name                                                                                                                                                                                                                                                                                                                                               | Command                                                                   | Expected RED                                                                 | Observed result and reason                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-M4-5 (Terraform)   | `infra/terraform/tests/web_infra.tftest.hcl` — `accepts_web_defaults`, 4 `rejects_*` runs, `provisions_web_auth_secret_containers_without_plaintext_versions`, `enforces_dedicated_least_privilege_web_iam`, `configures_free_tier_cloud_run_web_service_and_production_env`, `propagates_region_and_web_variable_overrides`, `exposes_non_sensitive_web_outputs_and_identity_wiring` | `terraform test` (offline `hashicorp/terraform:1.17.2`, CI-mirror)        | Missing-contract RED (`web_image` and `web_allowed_email` not yet declared)  | **Missing-contract RED:** `accepts_web_defaults` failed with `Reference to undeclared input variable` (`web_image`, `web_allowed_email`); Terraform skipped the remaining 9 runs in `web_infra.tftest.hcl`. |
| AC-M4-5 (CD workflow) | `scripts/deploy-web-workflow.test.ts` — `restricts trigger strictly to manual workflow_dispatch on main`, `enforces minimal permissions, WIF authentication, and SHA-pinned actions`, `builds apps/web/Dockerfile and deploys an immutable digest to Cloud Run Service without hardcoded secrets`                                                                                     | `pnpm exec vitest run --project unit scripts/deploy-web-workflow.test.ts` | Missing-contract RED (`.github/workflows/deploy-web.yml` does not exist yet) | **Missing-contract RED:** All 3 workflow contract tests failed with `AssertionError: Expected .github/workflows/deploy-web.yml to exist: expected false to be true`.                                        |
| AC-M4-5 (TF security) | `scripts/deploy-web-workflow.test.ts` — `declares web.tf and forbids secret versions, SA keys, primitive roles, mock/emulator env, and non-Cloud-Run allUsers`                                                                                                                                                                                                                        | `pnpm exec vitest run --project unit scripts/deploy-web-workflow.test.ts` | Missing-contract RED (`infra/terraform/web.tf` does not exist yet)           | **Missing-contract RED:** Failed with `AssertionError: Expected infra/terraform/web.tf to exist: expected undefined to be defined`.                                                                         |
| AC-M4-5 (Docs)        | `infra/terraform/README.md` (and `infra/terraform/terraform.tfvars.example` if updated)                                                                                                                                                                                                                                                                                               | Verified in Session 2                                                     | N/A (doc update)                                                             | Deferred to Session 2 per workflow.                                                                                                                                                                         |

### Unrelated existing regression evidence

- Terraform existing suites (CI-mirror `terraform test`): `tests/variables.tftest.hcl` (**23 passed**) and `tests/worker_infra.tftest.hcl` (**9 passed**) — **32 passed, 0 failed**.
- Vitest existing script suites (`pnpm exec vitest run --project unit scripts/architecture.test.ts scripts/craftsmanship.test.ts scripts/local-entry.test.ts scripts/skills.test.ts`): **4 passed (4), 8 passed (8)**.
- `pnpm run lint:architecture`: **passed** (`Architecture boundaries passed.`).
- `pnpm run typecheck`: **passed** across all 5 workspace projects.

### Terraform resource, variable, and output contract for Session 2

Because Terraform HCL `assert` blocks address resources, variables, and outputs directly, `infra/terraform/tests/web_infra.tftest.hcl` establishes the following singular, style-guide-compliant addresses (aligning with `worker.tf`, `iam.tf`, `variables.tf`, and `outputs.tf`):

- **Variables (`variables.tf`):**
  - `web_image` (`string`, non-empty validation, default placeholder such as `"europe-west3-docker.pkg.dev/job-scout-placeholder/job-scout/web:latest"` so existing `variables.tftest.hcl` and `worker_infra.tftest.hcl` continue to plan with only `project_id`).
  - `web_allowed_email` (`string`, validated against `^[^\s@]+@[^\s@]+\.[^\s@]+$` on `trimspace(...)`, safe `.example` placeholder default such as `"owner@example.com"`).
- **Secret Manager containers (`web.tf` or `storage.tf`; no plaintext `google_secret_manager_secret_version` resources):**
  - `google_secret_manager_secret.auth_secret` (`secret_id = "auth-secret"`, automatic replication)
  - `google_secret_manager_secret.auth_google_id` (`secret_id = "auth-google-id"`, automatic replication)
  - `google_secret_manager_secret.auth_google_secret` (`secret_id = "auth-google-secret"`, automatic replication)
- **IAM (`iam.tf`):**
  - `google_service_account.web` (`account_id = "job-scout-web"`)
  - `google_project_iam_member.web_firestore` (`role = "roles/datastore.user"`, member `serviceAccount:${google_service_account.web.email}`)
  - `google_project_iam_member.web_logging` (`role = "roles/logging.logWriter"`, member `serviceAccount:${google_service_account.web.email}`)
  - `google_secret_manager_secret_iam_member.web_auth_secret_accessor` (resource-level `secret_id = google_secret_manager_secret.auth_secret.secret_id`, `role = "roles/secretmanager.secretAccessor"`, member `job-scout-web`)
  - `google_secret_manager_secret_iam_member.web_auth_google_id_accessor` (resource-level `secret_id = google_secret_manager_secret.auth_google_id.secret_id`, `role = "roles/secretmanager.secretAccessor"`, member `job-scout-web`)
  - `google_secret_manager_secret_iam_member.web_auth_google_secret_accessor` (resource-level `secret_id = google_secret_manager_secret.auth_google_secret.secret_id`, `role = "roles/secretmanager.secretAccessor"`, member `job-scout-web`)
  - `google_service_account_iam_member.ci_web_act_as` (`role = "roles/iam.serviceAccountUser"` on `job-scout-web` for `job-scout-ci`)
  - `google_cloud_run_v2_service_iam_member.web_public_invoker` (`name = google_cloud_run_v2_service.web.name`, `location = var.region`, `role = "roles/run.invoker"`, `member = "allUsers"`) — the **only** `allUsers` binding in the entire Terraform configuration.
- **Cloud Run Service (`web.tf`):**
  - `google_cloud_run_v2_service.web` (`name = "job-scout-web"`, `location = var.region`, `ingress = "INGRESS_TRAFFIC_ALL"`, `template[0].service_account = google_service_account.web.email`, `min_instance_count = 0`, `max_instance_count = 2`, `cpu = "1"`, `memory = "512Mi"`, `cpu_idle = true`, `lifecycle.ignore_changes` on `template[0].containers[0].image`).
  - Plain env vars: `JOBSCOUT_ENV = "production"`, `JOBSCOUT_PROVIDER_MODE = "live_integration"`, `GOOGLE_CLOUD_PROJECT = var.project_id`, `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN = tostring(var.ai_max_requests_per_run)`, `JOBSCOUT_AI_MAX_TOKENS_PER_RUN = tostring(var.ai_max_tokens_per_run)`, `JOBSCOUT_ALLOWED_EMAIL = var.web_allowed_email`.
  - Secret env vars (`value_source.secret_key_ref`, `version = "latest"`, no plaintext `value`): `AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`.
  - Forbidden env vars: never `JOBSCOUT_MOCK_AUTH`, never `FIRESTORE_EMULATOR_HOST`, never `GEMINI_API_KEY`.
- **Outputs (`outputs.tf`):**
  - `web_service_name`, `web_service_url`, `web_service_account_email` (all non-empty and non-sensitive).

## Pre-freeze craftsmanship review

Applied `code-simplifier`, `clean-code-ts-react`, `gcp-terraform`, `terraform-style-guide`, `free-tier-governance`, `security-review`, and pre-commit `full-code-review` (`code-review` + `ai-code-review`) before committing `1f9015119dbd07c9f28098014ea8e84363f8b1ba`:

- **Provider schema verification:** Inspected the locked `hashicorp/google v8.12.0` provider schema offline via `terraform providers schema -json` to confirm `google_cloud_run_v2_service.template[0].scaling[0].{min_instance_count,max_instance_count}`, `containers[0].resources[0].{cpu_idle,limits}`, `containers[0].env` (`set` nesting mode), and `google_cloud_run_v2_service_iam_member` attributes.
- **Concrete findings fixed before freeze:**
  1. `scripts/deploy-web-workflow.test.ts`: Removed unnecessary nullish coalescing (`match.index ?? 0` → `match.index`) flagged by `@typescript-eslint/no-unnecessary-condition` and replaced the arbitrary 400-character backward slice for `allUsers` resource attribution with `content.slice(0, match.index)` so large resource blocks are always attributed accurately.
  2. `scripts/deploy-web-workflow.test.ts`: Added explicit assertions for `--image`, `--region`, and `--project` flags on the Cloud Run Service deploy step to align with `deploy-worker.yml` safety conventions.
- **Formatting & lint evidence:**
  - `terraform fmt -check -recursive`: **passed** (exit `0`).
  - `pnpm exec prettier --check scripts/deploy-web-workflow.test.ts`: **passed** (exit `0`).
  - `pnpm exec eslint --max-warnings=0 scripts/deploy-web-workflow.test.ts`: **passed** (0 errors, 0 warnings).
  - `pnpm run lint:architecture`: **passed**.
- **Complexity justification (KISS / YAGNI):** Zero new npm or Terraform dependencies; pure Node built-ins (`node:fs`, `node:path`) and Terraform `mock_provider "google" {}` only.
- **Pre-commit `full-code-review`:** `0` Red Flags (`Verdict: Ready to commit`).

## Owner review and readiness

- **Readiness:** Ready for owner handoff review and a fresh **Session 2 (Implementation Engineer)** conversation on branch `test/m4-slice-c-web-terraform-cd`.
- **Known limitations:**
  - Offline `mock_provider "google" {}` tests and static workflow contract tests cannot verify live GCP API provisioning, real IAM propagation, Google OAuth callback redirects, or live GitHub Actions WIF token exchange. Those remain gated on explicit owner authorization for live `terraform plan`/`apply` and manual `workflow_dispatch` execution.
  - Note for local `terraform test` runs when a gitignored `infra/terraform/terraform.tfvars` exists locally: Terraform auto-loads `terraform.tfvars`, which can override default assertions in `variables.tftest.hcl`. Run offline verification in a clean copy (matching CI) when `terraform.tfvars` is present locally.
- **Points for owner review:**
  - Confirm the frozen test baseline SHA (`1f9015119dbd07c9f28098014ea8e84363f8b1ba`), protected file paths, and Terraform resource/variable/output contract above before starting Session 2.
