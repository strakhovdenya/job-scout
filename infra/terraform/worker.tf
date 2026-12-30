resource "google_cloud_run_v2_job" "worker" {
  project  = var.project_id
  name     = "job-scout-worker"
  location = var.region

  template {
    task_count = 1

    template {
      service_account = google_service_account.worker.email
      max_retries     = 0
      timeout         = "2400s"

      containers {
        image = var.worker_image

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        env {
          name  = "JOBSCOUT_ENV"
          value = "production"
        }

        env {
          name  = "JOBSCOUT_PROVIDER_MODE"
          value = "live_integration"
        }

        env {
          name  = "GOOGLE_CLOUD_PROJECT"
          value = var.project_id
        }

        env {
          name  = "JOBSCOUT_AI_MAX_REQUESTS_PER_RUN"
          value = tostring(var.ai_max_requests_per_run)
        }

        env {
          name  = "JOBSCOUT_AI_MAX_TOKENS_PER_RUN"
          value = tostring(var.ai_max_tokens_per_run)
        }

        env {
          name  = "JOBSCOUT_WORKER_CONFIG_DOC"
          value = var.worker_config_doc
        }

        env {
          name  = "JOBSCOUT_WORKER_DEADLINE_MS"
          value = tostring(var.worker_deadline_ms)
        }

        env {
          name  = "JOBSCOUT_SCREENING_TPM"
          value = tostring(var.screening_tpm)
        }

        env {
          name  = "JOBSCOUT_SCREENING_RPM"
          value = tostring(var.screening_rpm)
        }

        env {
          name = "GEMINI_API_KEY"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.gemini_api_key.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].template[0].containers[0].image]
  }

  depends_on = [
    google_project_service.required["run.googleapis.com"],
    google_secret_manager_secret_iam_member.worker_gemini_secret_accessor,
  ]
}

resource "google_cloud_scheduler_job" "worker_daily" {
  project     = var.project_id
  name        = "job-scout-worker-daily"
  region      = var.region
  description = "Triggers the bounded JobScout worker Cloud Run Job once daily."
  schedule    = var.worker_schedule
  time_zone   = var.worker_schedule_timezone
  paused      = var.scheduler_paused

  http_target {
    http_method = "POST"
    uri         = "https://${var.region}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${var.project_id}/jobs/${google_cloud_run_v2_job.worker.name}:run"

    oauth_token {
      service_account_email = google_service_account.scheduler.email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  depends_on = [
    google_project_service.required["cloudscheduler.googleapis.com"],
    google_cloud_run_v2_job_iam_member.scheduler_worker_invoker,
  ]
}
