# Implementation Engineer handoff — M4 Slice C (`apps/web` Cloud Run Service Terraform + manual WIF `deploy-web.yml`)

## Approved scope and Git references

- **Approved PRD:** `docs/m4-job-inbox-prd.md` (`AC-M4-5`, Non-functional requirements, Technical constraints)
- **Test Engineer handoff:** `docs/m4-slice-c-test-handoff.md`
- **Base branch and full SHA:** `main` @ `c97361e94065d0697623dc9c55e5ea6dc64e9782`
- **Task branch:** `test/m4-slice-c-web-terraform-cd`
- **Frozen test baseline SHA:** `1f9015119dbd07c9f28098014ea8e84363f8b1ba` (handoff commit: `5d4243775b9f3d57e42b08c8147153a7b93911ec`)

## Baseline integrity verification

Verified via `git diff 1f9015119dbd07c9f28098014ea8e84363f8b1ba -- <protected paths>` — **0 bytes changed** on all four protected files:

- `infra/terraform/tests/web_infra.tftest.hcl`
- `scripts/deploy-web-workflow.test.ts`
- `infra/terraform/tests/variables.tftest.hcl`
- `infra/terraform/tests/worker_infra.tftest.hcl`

No files under `apps/*` or `packages/*` were modified, and `infra/terraform/worker.tf` behavior is untouched.

## Implemented changes (`AC-M4-5`)

- **`infra/terraform/web.tf` (new):**
  - Secret Manager containers only (no plaintext secret versions): `auth-secret`, `auth-google-id`, `auth-google-secret` with automatic replication.
  - `google_cloud_run_v2_service.web` (`job-scout-web`) with `location = var.region`, `ingress = "INGRESS_TRAFFIC_ALL"`, `service_account = google_service_account.web.email`, `min_instance_count = 0`, `max_instance_count = 2`, `cpu = "1"`, `memory = "512Mi"`, `cpu_idle = true`, `lifecycle.ignore_changes` on container image.
  - Required production env vars (`JOBSCOUT_ENV`, `JOBSCOUT_PROVIDER_MODE`, `GOOGLE_CLOUD_PROJECT`, `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN`, `JOBSCOUT_AI_MAX_TOKENS_PER_RUN`, `JOBSCOUT_ALLOWED_EMAIL`) and `secret_key_ref` bindings (`AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `version = "latest"`). Zero `JOBSCOUT_MOCK_AUTH`, `FIRESTORE_EMULATOR_HOST`, or `GEMINI_API_KEY`.
- **`infra/terraform/iam.tf`:**
  - Dedicated `job-scout-web` runtime service account (`roles/datastore.user`, `roles/logging.logWriter`, resource-level `roles/secretmanager.secretAccessor` only on its 3 auth secrets).
  - `ci_web_act_as` (`roles/iam.serviceAccountUser` for `job-scout-ci` on `job-scout-web`).
  - `web_public_invoker` (`roles/run.invoker` for `allUsers` strictly on `google_cloud_run_v2_service.web`). Zero `allUsers` on Firestore, Secret Manager, or the worker.
- **`infra/terraform/variables.tf` & `infra/terraform/terraform.tfvars.example`:**
  - Added `web_image` (non-empty validation, placeholder default) and `web_allowed_email` (email format validation, `owner@example.com` default).
- **`infra/terraform/outputs.tf`:**
  - Added non-sensitive outputs `web_service_account_email`, `web_service_name`, and `web_service_url`.
- **`infra/terraform/README.md`:**
  - Updated layout, implemented resources, Free-Tier forecast (Cloud Run Service + 4 total Secret Manager secrets), and deferred scope.
- **`.github/workflows/deploy-web.yml` (new):**
  - Mirrors `.github/workflows/deploy-worker.yml`: `workflow_dispatch` only, `if: github.ref == 'refs/heads/main'`, top-level `permissions: contents: read`, job-level `id-token: write`, `environment: production`, `concurrency` with `cancel-in-progress: false`, `timeout-minutes: 20`, SHA-pinned actions (`actions/checkout` with `persist-credentials: false`, `google-github-actions/auth` via WIF, `google-github-actions/setup-gcloud`), builds `apps/web/Dockerfile`, resolves `image_summary.fully_qualified_digest`, and deploys via `gcloud run services update` with `--image`, `--region`, `--project`.

## GREEN-to-REFACTOR (`code-simplifier`) & `security-review`

- Retained explicit singular resource blocks in `web.tf` and `iam.tf` to match existing `storage.tf` / `worker.tf` conventions and the frozen `web_infra.tftest.hcl` contract without speculative indirection.
- Confirmed zero plaintext secret versions, zero static service account keys, zero primitive roles (`roles/owner`, `roles/editor`), zero mock/emulator env vars, and `allUsers` scoped exclusively to `google_cloud_run_v2_service_iam_member.web_public_invoker`.
- Zero new npm or Terraform dependencies.

## Verification evidence

### Offline Terraform (clean CI-mirror copy, `hashicorp/terraform:1.17.2`, zero live cloud calls)

- `terraform fmt -check -recursive` — **passed** (exit `0`)
- `terraform init -backend=false -input=false` — **passed** (exit `0`, reused locked `hashicorp/google v8.12.0`)
- `terraform validate` — **passed** (exit `0`, `Success! The configuration is valid.`)
- `terraform test` — **passed** (exit `0`, `Success! 42 passed, 0 failed.` — `variables`: 23/23, `web_infra`: 10/10, `worker_infra`: 9/9)

### Repo checks (local Windows PowerShell)

- `pnpm.cmd run format:check` — **passed** (`All matched files use Prettier code style!`)
- `pnpm.cmd run lint:architecture` — **passed** (`Architecture boundaries passed.`)
- `pnpm.cmd run lint:skills` — **passed** (`Skill identities, references and canonical templates passed.`)
- `pnpm.cmd run typecheck` — **passed** (all 5 workspace projects)
- `pnpm.cmd exec eslint --max-warnings=0 scripts/deploy-web-workflow.test.ts` — **passed** (0 errors, 0 warnings)
- `pnpm.cmd exec vitest run --project unit scripts/deploy-web-workflow.test.ts scripts/architecture.test.ts scripts/craftsmanship.test.ts scripts/local-entry.test.ts scripts/skills.test.ts` — **passed** (5 files, 12/12 tests)
- Full `eslint --max-warnings=0 .` hit the default 2 GB Node heap limit locally (`FATAL ERROR: Reached heap limit`), and 3 unrelated existing tests failed under the Windows sandbox (`private-report-publication.test.ts` and `.supplementary.test.ts` symlink/hardlink `EPERM`, and `manual-foreground/session.test.ts`). No `apps/*` or `packages/*` files were modified in this slice; final full-suite verification will be confirmed on GitHub Actions CI for the PR head.

## Known limitations and next steps

- Offline `mock_provider "google" {}` tests and static workflow contract tests do not verify live GCP API provisioning, real IAM propagation, Google OAuth redirects, or live WIF token exchange.
- Live `terraform plan` / `terraform apply`, populating Secret Manager secret versions (`auth-secret`, `auth-google-id`, `auth-google-secret`), and running manual `workflow_dispatch` for `deploy-web.yml` remain gated on explicit owner authorization.
