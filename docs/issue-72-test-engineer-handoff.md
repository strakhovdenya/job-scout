# Test Engineer handoff — Issue #72

## Approved scope and Git references

- **Issue:** `#72` — `feat(infra): add Phase 1 Terraform for Cloud Run Job worker within GCP Free Tier` (<https://github.com/strakhovdenya/job-scout/issues/72>)
- **Approved Issue revision:** `updatedAt` `2026-12-25T19:11:58Z`, body SHA-256 `6c40282cb766a7d18dc53b14647a4fd9e87cc8b3255badb8430029145dc1cb42` (approved by owner for Session 1 Test Engineer execution)
- **Base branch and full SHA:** `origin/main` at `b50e9321e6bca12a469482f86040bf73f135e215`
- **Task branch:** `test/72-m5-phase1-worker-terraform`
- **Published frozen test baseline SHA:** `bdf55843aedb87dd6e402a98ecf8539bb2358afc` (`test(infra): add offline Terraform tests for Phase 1 worker infrastructure`; pushed to `origin/test/72-m5-phase1-worker-terraform`, no PR created)

## Protected files

Each repository-relative path below belongs to the frozen test baseline at `bdf55843aedb87dd6e402a98ecf8539bb2358afc` and must not be weakened or altered in Session 2 without explicit owner approval:

- `infra/terraform/tests/variables.tftest.hcl` (existing 4 runs preserved byte-for-byte; 1 Phase 1 defaults run and 18 negative boundary runs appended)
- `infra/terraform/tests/worker_infra.tftest.hcl` (new; 9 offline `mock_provider "google" {}` runs)

No production `.tf` files (`apis.tf`, `storage.tf`, `iam.tf`, `worker.tf`, `outputs.tf`, `variables.tf`), no nonfunctional scaffolding, and nothing under `apps/` or `packages/` were modified.

## Acceptance criteria and RED evidence

All offline Terraform commands were executed using `hashicorp/terraform:1.17.2` (matching `.github/workflows/ci.yml`) against `infra/terraform` with no GCP credentials and no live API calls:

- `terraform fmt -check -recursive` — **passed** (exit `0`)
- `terraform init -backend=false -input=false` — **passed** (exit `0`, reused locked `hashicorp/google v8.12.0`)
- `terraform validate` — **passed** (exit `0`, `Success! The configuration is valid.`)
- `terraform test` — **expected RED** (exit `1`, `Failure! 4 passed, 2 failed, 26 skipped.`)

| Criterion                       | Protected test file and exact test name                                                                                                                                                                                                                                                                                                                                                                               | Command               | Expected RED                                                                       | Observed result and reason                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1, TR-1, INV-3, INV-4        | `infra/terraform/tests/variables.tftest.hcl` — `accepts_phase1_defaults` and 18 `rejects_*` runs (`worker_config_doc`, `ai_max_requests_per_run`, `ai_max_tokens_per_run`, `worker_deadline_ms`, `artifact_registry_keep_count`, `github_repository`, `worker_schedule`, `worker_schedule_timezone`)                                                                                                                  | `terraform test`      | Missing-contract RED (Phase 1 variables not yet declared in `variables.tf`)        | **Missing-contract RED:** `accepts_phase1_defaults` failed with `Reference to undeclared input variable` for all 9 new Phase 1 variables; Terraform skipped the remaining 18 negative runs in the file.               |
| AC-2, TR-2, INV-1..INV-4        | `infra/terraform/tests/worker_infra.tftest.hcl` — `enables_required_gcp_apis_without_destroy_disable`, `provisions_free_tier_artifact_registry_with_cleanup_policies`, `provisions_firestore_native_with_delete_protection`, `provisions_gemini_secret_container_without_plaintext_version`, `enforces_least_privilege_iam_and_github_wif_restriction`, `propagates_region_keep_count_scheduler_and_github_overrides` | `terraform test`      | Missing-contract RED (Phase 1 GCP resources not yet declared in `infra/terraform`) | **Missing-contract RED:** `enables_required_gcp_apis_without_destroy_disable` failed with `Reference to undeclared resource` (`google_project_service.required`); Terraform skipped the remaining 8 runs in the file. |
| AC-3, TR-2, INV-1, INV-3, INV-4 | `infra/terraform/tests/worker_infra.tftest.hcl` — `configures_bounded_cloud_run_worker_job`, `configures_paused_daily_cloud_scheduler_job`, `exposes_non_sensitive_outputs_and_identity_wiring`                                                                                                                                                                                                                       | `terraform test`      | Missing-contract RED (Cloud Run Job, Scheduler, and `outputs.tf` not yet declared) | **Missing-contract RED:** Skipped after `enables_required_gcp_apis_without_destroy_disable` failed on undeclared `google_project_service.required`.                                                                   |
| AC-4                            | Documentation (`infra/terraform/README.md`, `infra/terraform/terraform.tfvars.example`, `docs/architecture.md`)                                                                                                                                                                                                                                                                                                       | Verified in Session 2 | N/A (doc criterion)                                                                | Deferred to Session 2 per workflow.                                                                                                                                                                                   |

### Unrelated existing regression results

- All `4` pre-existing test runs in `infra/terraform/tests/variables.tftest.hcl` (`accepts_valid_production_configuration`, `rejects_emulator_demo_project`, `rejects_non_european_region`, `rejects_unknown_environment`) **passed** (`4 passed`).

### Resource address and output contract for Session 2

Because Terraform HCL `assert` blocks address resources and outputs directly, `infra/terraform/tests/worker_infra.tftest.hcl` establishes the following singular, style-guide-compliant addresses (matching Issue `#72`'s `apis.tf`, `storage.tf`, `iam.tf`, `worker.tf`, `outputs.tf` layout):

- **APIs (`apis.tf`):** `google_project_service.required` (`for_each` keyed by the 8 required API service names, `disable_on_destroy = false`).
- **Storage & Secrets (`storage.tf`):** `google_artifact_registry_repository.job_scout` (`repository_id = "job-scout"`), `google_firestore_database.default` (`name = "(default)"`), `google_secret_manager_secret.gemini_api_key` (`secret_id = "gemini-api-key"`).
- **IAM & WIF (`iam.tf`):** `google_service_account.worker`, `google_service_account.scheduler`, `google_service_account.ci`, `google_project_iam_member.worker_firestore`, `google_project_iam_member.worker_logging`, `google_secret_manager_secret_iam_member.worker_gemini_secret_accessor` (pass `secret_id = google_secret_manager_secret.gemini_api_key.secret_id` so it is known at plan time), `google_cloud_run_v2_job_iam_member.scheduler_worker_invoker`, `google_artifact_registry_repository_iam_member.ci_artifact_writer` (pass `repository = google_artifact_registry_repository.job_scout.repository_id`), `google_iam_workload_identity_pool.github`, `google_iam_workload_identity_pool_provider.github`, `google_service_account_iam_member.ci_wif_user`.
- **Worker & Scheduler (`worker.tf`):** `google_cloud_run_v2_job.worker` (`GEMINI_API_KEY` via `value_source.secret_key_ref` using `secret = google_secret_manager_secret.gemini_api_key.secret_id`), `google_cloud_scheduler_job.worker_daily`.
- **Variables (`variables.tf`):** `worker_image` must provide a valid default placeholder so `variables { project_id = "job-scout-prod" }` plans cleanly in both test files without breaking existing `variables.tftest.hcl` runs.
- **Outputs (`outputs.tf`):** `artifact_registry_repository`, `worker_job_name`, `worker_service_account_email`, `scheduler_job_name`, `ci_deployer_service_account_email`, `workload_identity_provider_name`, `gemini_secret_name` (all non-empty and non-sensitive).

## Pre-freeze craftsmanship review

Applied `code-simplifier`, `terraform-style-guide`, `gcp-terraform`, `free-tier-governance`, `security-review`, and `full-code-review` (`code-review` + `ai-code-review`) before committing the frozen baseline:

- **Schema & function verification:** Inspected the locked `hashicorp/google v8.12.0` provider schema offline via `terraform providers schema -json` to confirm `cleanup_policies` and `containers.env` are `set` blocks (requiring `for`/`anytrue` comprehensions rather than index `[0]`) and verified `issensitive()` availability in `hashicorp/terraform:1.17.2 console`.
- **Concrete finding fixed before freeze:**
  1. `infra/terraform/tests/worker_infra.tftest.hcl`: Replaced `coalesce(e.value, "") == ""` with `(e.value == null || e.value == "")` on the `GEMINI_API_KEY` env check because Terraform's `coalesce()` skips both `null` and `""` and would throw an error when `e.value` is omitted for a `secret_key_ref` env var.
- **Formatting & validation evidence:** `terraform fmt -check -recursive` exited `0`, `terraform init -backend=false -input=false` exited `0`, and `terraform validate` succeeded (`Success! The configuration is valid.`).
- **Determinism & complexity justification (KISS / YAGNI):** Tests use only `mock_provider "google" {}` with no external network calls, no credentials, and no custom test wrappers. Computed provider attributes (`google_service_account.*.email`, `google_iam_workload_identity_pool_provider.github.name`, and outputs referencing them) are verified in one offline `command = apply` run (`exposes_non_sensitive_outputs_and_identity_wiring`), while all planned resource and variable assertions use `command = plan`.
- **Security & pre-commit `full-code-review`:** Zero secrets, zero real project IDs, zero state or `.tfvars` files, and `0` Red Flags (`Verdict: Ready to commit`).

## Owner review and readiness

- **Readiness:** Ready for owner handoff review and Session 2 (`implementation-engineer`) in a fresh conversation on branch `test/72-m5-phase1-worker-terraform`.
- **Known limitations:**
  - Offline `mock_provider "google" {}` tests verify Terraform configuration, variable validations, IAM scopes, WIF CEL condition, Free-Tier bounds, and non-sensitive outputs, but cannot verify live GCP API enablement, real IAM propagation, or Cloud Run Job execution. Those remain covered by owner-authorized live `terraform plan`/`apply` and manual verification in a later phase.
  - Because Terraform `assert` blocks cannot reflectively list undeclared resources of a type, the absence of `google_service_account_key`, `google_secret_manager_secret_version`, Firestore TTL policies, `roles/owner`, `roles/editor`, and `allUsers` (`INV-1`, `INV-3`) must also be verified by diff review in Session 2.
- **Points for owner review:**
  - Confirm the frozen test baseline SHA (`bdf55843aedb87dd6e402a98ecf8539bb2358afc`), protected file paths, and expected Terraform resource addresses listed above before starting Session 2.
