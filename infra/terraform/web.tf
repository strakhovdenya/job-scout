# Secret containers only: the owner populates secret versions out-of-band in GCP.
resource "google_secret_manager_secret" "auth_secret" {
  project   = var.project_id
  secret_id = "auth-secret"

  replication {
    auto {}
  }

  depends_on = [google_project_service.required["secretmanager.googleapis.com"]]
}

resource "google_secret_manager_secret" "auth_google_id" {
  project   = var.project_id
  secret_id = "auth-google-id"

  replication {
    auto {}
  }

  depends_on = [google_project_service.required["secretmanager.googleapis.com"]]
}

resource "google_secret_manager_secret" "auth_google_secret" {
  project   = var.project_id
  secret_id = "auth-google-secret"

  replication {
    auto {}
  }

  depends_on = [google_project_service.required["secretmanager.googleapis.com"]]
}

resource "google_cloud_run_v2_service" "web" {
  project  = var.project_id
  name     = "job-scout-web"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.web.email

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      image = var.web_image

      resources {
        cpu_idle = true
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
        name  = "JOBSCOUT_ALLOWED_EMAIL"
        value = var.web_allowed_email
      }

      env {
        name = "AUTH_SECRET"

        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.auth_secret.secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "AUTH_GOOGLE_ID"

        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.auth_google_id.secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "AUTH_GOOGLE_SECRET"

        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.auth_google_secret.secret_id
            version = "latest"
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image]
  }

  depends_on = [
    google_project_service.required["run.googleapis.com"],
    google_secret_manager_secret_iam_member.web_auth_secret_accessor,
    google_secret_manager_secret_iam_member.web_auth_google_id_accessor,
    google_secret_manager_secret_iam_member.web_auth_google_secret_accessor,
  ]
}
