# M5 Phase 1 Owner Bootstrap Runbook (`job-scout-worker`)

This runbook lists the exact manual steps for the **first real Google Cloud deployment** of the stateless JobScout Cloud Run Job worker (`apps/worker`).

> **Authorization rule:** Every `gcloud`, `docker push`, and live `terraform` command below changes real cloud resources or billing. Run each step only with explicit owner authorization. Never commit `backend.hcl`, `terraform.tfvars`, state files, or secret values.

## 0. Choose region before creating anything

Firestore `(default)` database location is **immutable** after creation.

| Region         | Location  | Cloud Run overage tier | Notes                                                       |
| -------------- | --------- | ---------------------- | ----------------------------------------------------------- |
| `europe-west3` | Frankfurt | Tier 2                 | Current Terraform default (`infra/terraform/variables.tf`). |
| `europe-west1` | Belgium   | Tier 1                 | Lower overage cost if usage ever exceeds Always Free.       |

Verify current pricing and availability before proceeding:

- <https://cloud.google.com/run/pricing>
- <https://cloud.google.com/firestore/pricing>
- <https://cloud.google.com/free/docs/free-cloud-features>

Set shell variables for this session (replace placeholders):

```sh
export PROJECT_ID="your-gcp-project-id"   # must NOT start with demo-
export REGION="europe-west3"              # or europe-west1
export STATE_BUCKET="${PROJECT_ID}-tfstate"
export BILLING_ACCOUNT="XXXXXX-XXXXXX-XXXXXX"
export OWNER_EMAIL="you@example.com"
```

## 1. Create the GCP project and link billing

```sh
gcloud projects create "${PROJECT_ID}" --name="JobScout Production"
gcloud billing projects link "${PROJECT_ID}" --billing-account="${BILLING_ACCOUNT}"
gcloud config set project "${PROJECT_ID}"
```

## 2. Create the remote Terraform state bucket (out-of-band)

Create the GCS bucket **outside** Terraform so there is no chicken-and-egg state dependency. Enable uniform bucket-level access, enforce public access prevention, enable object versioning, and restrict IAM to the owner identity.

```sh
gcloud storage buckets create "gs://${STATE_BUCKET}" \
  --project="${PROJECT_ID}" \
  --location="${REGION}" \
  --uniform-bucket-level-access \
  --public-access-prevention=enforced

gcloud storage buckets update "gs://${STATE_BUCKET}" --versioning

gcloud storage buckets add-iam-policy-binding "gs://${STATE_BUCKET}" \
  --member="user:${OWNER_EMAIL}" \
  --role="roles/storage.objectAdmin"
```

## 3. Configure local gitignored Terraform files

```sh
cd infra/terraform
cp backend.hcl.example backend.hcl
cp terraform.tfvars.example terraform.tfvars
```

Edit `backend.hcl`:

```hcl
bucket = "<your STATE_BUCKET>"
prefix = "job-scout/phase1"
```

Edit `terraform.tfvars`:

```hcl
project_id       = "<your PROJECT_ID>"
region           = "<your REGION>"
environment      = "production"
scheduler_paused = true
```

Initialize Terraform with the remote GCS backend:

```sh
terraform init -backend-config=backend.hcl -input=false
```

## 4. Bootstrap Artifact Registry and push the first worker image

Cloud Run Job creation validates that `var.worker_image` exists in Artifact Registry. Enable the required APIs and create the repository first using a targeted apply:

```sh
terraform apply \
  -target=google_project_service.required \
  -target=google_artifact_registry_repository.job_scout
```

Return to the repository root, build and push the initial `apps/worker` image, and capture its immutable `@sha256:` digest:

```sh
cd ../..
REPO="${REGION}-docker.pkg.dev/${PROJECT_ID}/job-scout"
GIT_SHA="$(git rev-parse HEAD)"

gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet
docker build --file apps/worker/Dockerfile --tag "${REPO}/worker:${GIT_SHA}" .
docker push "${REPO}/worker:${GIT_SHA}"

IMAGE_DIGEST="$(gcloud artifacts docker images describe "${REPO}/worker:${GIT_SHA}" \
  --format='value(image_summary.fully_qualified_digest)')"
echo "Initial worker_image: ${IMAGE_DIGEST}"
```

Set `worker_image = "<IMAGE_DIGEST>"` in `infra/terraform/terraform.tfvars`.

## 5. Run the full initial `terraform plan` and `apply`

```sh
cd infra/terraform
terraform plan -out=phase1.tfplan
```

Review the plan carefully:

- No unexpected `destroy` or `-/+ replace`.
- `google_cloud_scheduler_job.worker_daily` has `paused = true`.
- `google_iam_workload_identity_pool_provider.github.attribute_condition` restricts both `assertion.repository` and `assertion.ref == 'refs/heads/main'`.
- `google_secret_manager_secret.gemini_api_key` creates the container only (no secret version).

After reviewing the plan:

```sh
terraform apply phase1.tfplan
rm -f phase1.tfplan
terraform output
```

## 6. Populate `gemini-api-key` out-of-band

Store the API key in a temporary file outside the repo (or pipe via stdin) so it never enters Git or shell history:

```sh
# Example using a local file outside the repository (delete it after upload):
gcloud secrets versions add gemini-api-key \
  --project="${PROJECT_ID}" \
  --data-file="/path/to/gemini-api-key.txt"
```

Verify the version exists without printing its value:

```sh
gcloud secrets versions list gemini-api-key --project="${PROJECT_ID}"
```

## 7. Configure GitHub Actions repository variables (for manual CD)

In GitHub → **Settings → Secrets and variables → Actions → Variables** (non-secret values; do **not** add service account keys or `GEMINI_API_KEY`):

| Variable                  | Value from `terraform output`           |
| ------------------------- | --------------------------------------- |
| `GCP_PROJECT_ID`          | `${PROJECT_ID}`                         |
| `GCP_REGION`              | `${REGION}`                             |
| `GCP_WIF_PROVIDER`        | `workload_identity_provider_name`       |
| `GCP_CI_SERVICE_ACCOUNT`  | `ci_deployer_service_account_email`     |
| `GCP_ARTIFACT_REPOSITORY` | `artifact_registry_repository` _(opt.)_ |
| `GCP_WORKER_JOB_NAME`     | `worker_job_name` _(opt.)_              |

Optionally add a GitHub Environment named `production` with **Required reviewers** enabled. The workflow [deploy-worker.yml](../.github/workflows/deploy-worker.yml) runs only via `workflow_dispatch` on `refs/heads/main`.

Note: `google_cloud_run_v2_job.worker` ignores drift on `template[0].template[0].containers[0].image` so future `terraform apply` runs never revert image digests deployed by CD.

## 8. Seed `workerConfig/active` in Firestore

Create document `workerConfig/active` in the `(default)` Firestore database matching `workerJobConfigSchema` (`schemaVersion: 1`, `datasetId`, `scopeId`, `CandidateProfileV1`, and enabled permitted `jobicy` / `himalayas` source settings with a non-expired `SourcePolicy`). Keep real candidate profile data and API keys out of Git.

## 9. Run one manual execution and verify

Keep `scheduler_paused = true` during verification.

```sh
gcloud run jobs execute job-scout-worker \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --wait
```

Verify:

1. Execution exits `0` (or `143` if intentionally cancelled via `SIGTERM`).
2. A new `workerRuns/<runId>` document appears in Firestore with expected counts (`fetchedCount`, `deduplicatedCount`, `rankedCount`, `reusedCount`, `unrankedCount`, `verdictCounts`, `status`).
3. Cloud Logging shows clean structured logs with **no** `GEMINI_API_KEY`, raw prompts, raw vacancy descriptions, or candidate profile text.

## 10. Unpausing Cloud Scheduler (separate explicit step)

Only after step 9 succeeds and the owner approves daily execution:

1. Set `scheduler_paused = false` in `infra/terraform/terraform.tfvars`.
2. Run `terraform plan` and `terraform apply` after reviewing the diff.

## Emergency stop / rollback

- **Pause scheduler immediately:**
  ```sh
  gcloud scheduler jobs pause job-scout-worker-daily \
    --project="${PROJECT_ID}" \
    --location="${REGION}"
  ```
- **Cancel a running execution:**
  ```sh
  gcloud run jobs executions list --job=job-scout-worker \
    --project="${PROJECT_ID}" --region="${REGION}"
  gcloud run jobs executions cancel <EXECUTION_NAME> \
    --project="${PROJECT_ID}" --region="${REGION}"
  ```
- **Disable a compromised secret version:**
  ```sh
  gcloud secrets versions disable <VERSION_NUMBER> \
    --secret=gemini-api-key \
    --project="${PROJECT_ID}"
  ```
