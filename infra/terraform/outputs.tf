output "artifact_registry_repository" {
  description = "Artifact Registry Docker repository URL for the JobScout worker image."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.job_scout.repository_id}"
}

output "ci_deployer_service_account_email" {
  description = "Email of the GitHub Actions CI deployer service account."
  value       = google_service_account.ci.email
}

output "gemini_secret_name" {
  description = "Secret Manager secret ID holding the Gemini API key container."
  value       = google_secret_manager_secret.gemini_api_key.secret_id
}

output "scheduler_job_name" {
  description = "Name of the daily Cloud Scheduler job."
  value       = google_cloud_scheduler_job.worker_daily.name
}

output "web_service_account_email" {
  description = "Email of the Cloud Run Service web runtime service account."
  value       = google_service_account.web.email
}

output "web_service_name" {
  description = "Name of the JobScout Cloud Run Service web app."
  value       = google_cloud_run_v2_service.web.name
}

output "web_service_url" {
  description = "HTTPS URL of the JobScout Cloud Run Service web app."
  value       = google_cloud_run_v2_service.web.uri
}

output "worker_job_name" {
  description = "Name of the JobScout Cloud Run Job worker."
  value       = google_cloud_run_v2_job.worker.name
}

output "worker_service_account_email" {
  description = "Email of the Cloud Run Job worker runtime service account."
  value       = google_service_account.worker.email
}

output "workload_identity_provider_name" {
  description = "Full resource name of the GitHub Actions Workload Identity Pool Provider."
  value       = google_iam_workload_identity_pool_provider.github.name
}
