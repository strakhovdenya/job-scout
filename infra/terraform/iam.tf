resource "google_service_account" "web" {
  project      = var.project_id
  account_id   = "job-scout-web"
  display_name = "JobScout Cloud Run Service Web"
  description  = "Runtime identity for the JobScout private web inbox Cloud Run Service."

  depends_on = [google_project_service.required["iam.googleapis.com"]]
}

resource "google_service_account" "worker" {
  project      = var.project_id
  account_id   = "job-scout-worker"
  display_name = "JobScout Cloud Run Job Worker"
  description  = "Runtime identity for the bounded JobScout Cloud Run Job worker."

  depends_on = [google_project_service.required["iam.googleapis.com"]]
}

resource "google_service_account" "scheduler" {
  project      = var.project_id
  account_id   = "job-scout-scheduler"
  display_name = "JobScout Cloud Scheduler Invoker"
  description  = "Invoker identity used by Cloud Scheduler to trigger job-scout-worker."

  depends_on = [google_project_service.required["iam.googleapis.com"]]
}

resource "google_service_account" "ci" {
  project      = var.project_id
  account_id   = "job-scout-ci"
  display_name = "JobScout GitHub Actions Deployer"
  description  = "CI identity impersonated via GitHub Actions Workload Identity Federation."

  depends_on = [google_project_service.required["iam.googleapis.com"]]
}

resource "google_project_iam_member" "web_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.web.email}"
}

resource "google_project_iam_member" "web_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.web.email}"
}

resource "google_secret_manager_secret_iam_member" "web_auth_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.auth_secret.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.web.email}"
}

resource "google_secret_manager_secret_iam_member" "web_auth_google_id_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.auth_google_id.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.web.email}"
}

resource "google_secret_manager_secret_iam_member" "web_auth_google_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.auth_google_secret.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.web.email}"
}

resource "google_cloud_run_v2_service_iam_member" "web_public_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.web.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_project_iam_member" "worker_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_project_iam_member" "worker_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_secret_manager_secret_iam_member" "worker_gemini_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.gemini_api_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_cloud_run_v2_job_iam_member" "scheduler_worker_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.worker.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler.email}"
}

resource "google_artifact_registry_repository_iam_member" "ci_artifact_writer" {
  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.job_scout.repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.ci.email}"
}

resource "google_project_iam_member" "ci_run_developer" {
  project = var.project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.ci.email}"
}

resource "google_service_account_iam_member" "ci_web_act_as" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${google_service_account.web.email}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.ci.email}"
}

resource "google_service_account_iam_member" "ci_worker_act_as" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${google_service_account.worker.email}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.ci.email}"
}

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = "github-actions"
  display_name              = "GitHub Actions Pool"
  description               = "Workload Identity Pool for JobScout GitHub Actions deployments."

  depends_on = [
    google_project_service.required["iam.googleapis.com"],
    google_project_service.required["iamcredentials.googleapis.com"],
  ]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC Provider"
  attribute_condition                = "assertion.repository == '${var.github_repository}' && assertion.ref == 'refs/heads/main'"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.actor"      = "assertion.actor"
    "attribute.repository" = "assertion.repository"
  }

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "ci_wif_user" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${google_service_account.ci.email}"
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repository}"
}
