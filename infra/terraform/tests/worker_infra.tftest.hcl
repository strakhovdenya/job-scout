# Offline tests for Issue #72 M5 Phase 1 worker infrastructure.
# The mocked Google provider never contacts Google Cloud and needs no credentials.
mock_provider "google" {}

variables {
  project_id = "job-scout-prod"
}

run "enables_required_gcp_apis_without_destroy_disable" {
  command = plan

  assert {
    condition = alltrue([
      for api in [
        "run.googleapis.com",
        "cloudscheduler.googleapis.com",
        "firestore.googleapis.com",
        "artifactregistry.googleapis.com",
        "secretmanager.googleapis.com",
        "iam.googleapis.com",
        "iamcredentials.googleapis.com",
        "logging.googleapis.com",
      ] : contains(keys(google_project_service.required), api) && google_project_service.required[api].disable_on_destroy == false
    ])
    error_message = "All 8 required GCP APIs must be enabled with disable_on_destroy = false."
  }
}

run "provisions_free_tier_artifact_registry_with_cleanup_policies" {
  command = plan

  assert {
    condition     = google_artifact_registry_repository.job_scout.repository_id == "job-scout"
    error_message = "Artifact Registry repository_id must be job-scout."
  }

  assert {
    condition     = google_artifact_registry_repository.job_scout.location == var.region
    error_message = "Artifact Registry repository must be in var.region."
  }

  assert {
    condition     = google_artifact_registry_repository.job_scout.format == "DOCKER"
    error_message = "Artifact Registry repository format must be DOCKER."
  }

  assert {
    condition = anytrue([
      for policy in google_artifact_registry_repository.job_scout.cleanup_policies :
      policy.action == "DELETE" && anytrue([
        for cond in policy.condition : cond.tag_state == "UNTAGGED"
      ])
    ])
    error_message = "Artifact Registry must include a DELETE cleanup policy for UNTAGGED images."
  }

  assert {
    condition = anytrue([
      for policy in google_artifact_registry_repository.job_scout.cleanup_policies :
      policy.action == "KEEP" && anytrue([
        for recent in policy.most_recent_versions : recent.keep_count == var.artifact_registry_keep_count
      ])
    ])
    error_message = "Artifact Registry must include a KEEP cleanup policy retaining var.artifact_registry_keep_count (default 2) recent versions."
  }
}

run "provisions_firestore_native_with_delete_protection" {
  command = plan

  assert {
    condition     = google_firestore_database.default.name == "(default)"
    error_message = "Firestore database name must be (default)."
  }

  assert {
    condition     = google_firestore_database.default.location_id == var.region
    error_message = "Firestore database location_id must match var.region."
  }

  assert {
    condition     = google_firestore_database.default.type == "FIRESTORE_NATIVE"
    error_message = "Firestore database type must be FIRESTORE_NATIVE."
  }

  assert {
    condition     = google_firestore_database.default.delete_protection_state == "DELETE_PROTECTION_ENABLED"
    error_message = "Firestore database must enable DELETE_PROTECTION_ENABLED."
  }
}

run "provisions_gemini_secret_container_without_plaintext_version" {
  command = plan

  assert {
    condition     = google_secret_manager_secret.gemini_api_key.secret_id == "gemini-api-key"
    error_message = "Secret Manager container secret_id must be gemini-api-key."
  }

  assert {
    condition     = length(google_secret_manager_secret.gemini_api_key.replication) == 1
    error_message = "Secret Manager container must configure a replication policy."
  }
}

run "enforces_least_privilege_iam_and_github_wif_restriction" {
  command = plan

  assert {
    condition     = google_service_account.worker.account_id == "job-scout-worker"
    error_message = "Worker service account_id must be job-scout-worker."
  }

  assert {
    condition     = google_service_account.scheduler.account_id == "job-scout-scheduler"
    error_message = "Scheduler service account_id must be job-scout-scheduler."
  }

  assert {
    condition     = google_service_account.ci.account_id == "job-scout-ci"
    error_message = "CI deployer service account_id must be job-scout-ci."
  }

  assert {
    condition     = google_project_iam_member.worker_firestore.role == "roles/datastore.user"
    error_message = "Worker service account must be granted roles/datastore.user."
  }

  assert {
    condition     = google_project_iam_member.worker_logging.role == "roles/logging.logWriter"
    error_message = "Worker service account must be granted roles/logging.logWriter."
  }

  assert {
    condition     = google_secret_manager_secret_iam_member.worker_gemini_secret_accessor.secret_id == google_secret_manager_secret.gemini_api_key.secret_id && google_secret_manager_secret_iam_member.worker_gemini_secret_accessor.role == "roles/secretmanager.secretAccessor"
    error_message = "Worker secretAccessor binding must be scoped at resource level to gemini-api-key."
  }

  assert {
    condition     = google_cloud_run_v2_job_iam_member.scheduler_worker_invoker.name == google_cloud_run_v2_job.worker.name && google_cloud_run_v2_job_iam_member.scheduler_worker_invoker.location == var.region && google_cloud_run_v2_job_iam_member.scheduler_worker_invoker.role == "roles/run.invoker"
    error_message = "Scheduler run.invoker binding must be scoped at resource level to job-scout-worker."
  }

  assert {
    condition     = google_artifact_registry_repository_iam_member.ci_artifact_writer.repository == google_artifact_registry_repository.job_scout.repository_id && google_artifact_registry_repository_iam_member.ci_artifact_writer.location == var.region && google_artifact_registry_repository_iam_member.ci_artifact_writer.role == "roles/artifactregistry.writer"
    error_message = "CI deployer Artifact Registry binding must be scoped to the job-scout repository with roles/artifactregistry.writer."
  }

  assert {
    condition     = google_iam_workload_identity_pool_provider.github.oidc[0].issuer_uri == "https://token.actions.githubusercontent.com"
    error_message = "GitHub WIF OIDC issuer_uri must be https://token.actions.githubusercontent.com."
  }

  assert {
    condition = (
      google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == '${var.github_repository}' && assertion.ref == 'refs/heads/main'" ||
      google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == \"${var.github_repository}\" && assertion.ref == \"refs/heads/main\""
    )
    error_message = "GitHub WIF attribute_condition must restrict OIDC exchange strictly to assertion.repository == var.github_repository and assertion.ref == 'refs/heads/main'."
  }

  assert {
    condition     = google_service_account_iam_member.ci_wif_user.role == "roles/iam.workloadIdentityUser"
    error_message = "GitHub WIF binding must grant roles/iam.workloadIdentityUser on the CI service account."
  }
}

run "configures_bounded_cloud_run_worker_job" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_job.worker.name == "job-scout-worker"
    error_message = "Cloud Run Job name must be job-scout-worker."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.location == var.region
    error_message = "Cloud Run Job location must match var.region."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].task_count == 1
    error_message = "Cloud Run Job task_count must be 1."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].template[0].max_retries == 0
    error_message = "Cloud Run Job max_retries must be 0 to prevent AI quota retry storms."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].template[0].timeout == "2400s"
    error_message = "Cloud Run Job timeout must be 2400s."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].template[0].containers[0].resources[0].limits["cpu"] == "1"
    error_message = "Cloud Run Job container CPU limit must be 1."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].template[0].containers[0].resources[0].limits["memory"] == "512Mi"
    error_message = "Cloud Run Job container memory limit must be 512Mi."
  }

  assert {
    condition = alltrue([
      for k, expected in {
        JOBSCOUT_ENV                     = "production"
        JOBSCOUT_PROVIDER_MODE           = "live_integration"
        GOOGLE_CLOUD_PROJECT             = var.project_id
        JOBSCOUT_AI_MAX_REQUESTS_PER_RUN = tostring(var.ai_max_requests_per_run)
        JOBSCOUT_AI_MAX_TOKENS_PER_RUN   = tostring(var.ai_max_tokens_per_run)
        JOBSCOUT_WORKER_CONFIG_DOC       = var.worker_config_doc
        JOBSCOUT_WORKER_DEADLINE_MS      = tostring(var.worker_deadline_ms)
        JOBSCOUT_SCREENING_TPM           = tostring(var.screening_tpm)
        JOBSCOUT_SCREENING_RPM           = tostring(var.screening_rpm)
        } : anytrue([
          for e in google_cloud_run_v2_job.worker.template[0].template[0].containers[0].env :
          e.name == k && e.value == expected
      ])
    ])
    error_message = "Cloud Run Job must set all required Issue #70 runtime environment variables."
  }

  assert {
    condition = anytrue([
      for e in google_cloud_run_v2_job.worker.template[0].template[0].containers[0].env :
      e.name == "GEMINI_API_KEY" &&
      (e.value == null || e.value == "") &&
      length(e.value_source) == 1 &&
      length(e.value_source[0].secret_key_ref) == 1 &&
      e.value_source[0].secret_key_ref[0].secret == google_secret_manager_secret.gemini_api_key.secret_id &&
      e.value_source[0].secret_key_ref[0].version != ""
    ])
    error_message = "GEMINI_API_KEY must be injected via secret_key_ref pointing to gemini-api-key with no plaintext value."
  }
}

run "configures_paused_daily_cloud_scheduler_job" {
  command = plan

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.name == "job-scout-worker-daily"
    error_message = "Cloud Scheduler job name must be job-scout-worker-daily."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.region == var.region
    error_message = "Cloud Scheduler job region must match var.region."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.paused == true
    error_message = "Cloud Scheduler job must default to paused = true."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.schedule == "0 7 * * *"
    error_message = "Cloud Scheduler job schedule must default to 0 7 * * *."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.time_zone == "Europe/Berlin"
    error_message = "Cloud Scheduler job time_zone must default to Europe/Berlin."
  }

  assert {
    condition     = length(google_cloud_scheduler_job.worker_daily.http_target) == 1 && google_cloud_scheduler_job.worker_daily.http_target[0].http_method == "POST" && endswith(google_cloud_scheduler_job.worker_daily.http_target[0].uri, "/jobs/job-scout-worker:run")
    error_message = "Cloud Scheduler job must POST to the Cloud Run Job :run endpoint."
  }

  assert {
    condition     = length(google_cloud_scheduler_job.worker_daily.http_target[0].oauth_token) == 1
    error_message = "Cloud Scheduler job must authenticate with an OAuth token."
  }
}

run "propagates_region_keep_count_scheduler_and_github_overrides" {
  command = plan

  variables {
    region                       = "europe-west1"
    github_repository            = "octocat/job-scout-fork"
    artifact_registry_keep_count = 3
    scheduler_paused             = false
  }

  assert {
    condition     = google_artifact_registry_repository.job_scout.location == "europe-west1" && google_firestore_database.default.location_id == "europe-west1" && google_cloud_run_v2_job.worker.location == "europe-west1" && google_cloud_scheduler_job.worker_daily.region == "europe-west1"
    error_message = "All regional resources must honor var.region overrides."
  }

  assert {
    condition = anytrue([
      for policy in google_artifact_registry_repository.job_scout.cleanup_policies :
      policy.action == "KEEP" && anytrue([
        for recent in policy.most_recent_versions : recent.keep_count == 3
      ])
    ])
    error_message = "Artifact Registry KEEP policy must honor var.artifact_registry_keep_count overrides."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.paused == false
    error_message = "Cloud Scheduler job paused state must honor var.scheduler_paused."
  }

  assert {
    condition = (
      google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == 'octocat/job-scout-fork' && assertion.ref == 'refs/heads/main'" ||
      google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == \"octocat/job-scout-fork\" && assertion.ref == \"refs/heads/main\""
    )
    error_message = "GitHub WIF attribute_condition must honor var.github_repository overrides while keeping the refs/heads/main restriction."
  }
}

run "exposes_non_sensitive_outputs_and_identity_wiring" {
  command = apply

  assert {
    condition     = output.artifact_registry_repository != "" && !issensitive(output.artifact_registry_repository)
    error_message = "Output artifact_registry_repository must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.worker_job_name != "" && !issensitive(output.worker_job_name)
    error_message = "Output worker_job_name must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.worker_service_account_email != "" && !issensitive(output.worker_service_account_email)
    error_message = "Output worker_service_account_email must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.scheduler_job_name != "" && !issensitive(output.scheduler_job_name)
    error_message = "Output scheduler_job_name must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.ci_deployer_service_account_email != "" && !issensitive(output.ci_deployer_service_account_email)
    error_message = "Output ci_deployer_service_account_email must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.workload_identity_provider_name != "" && !issensitive(output.workload_identity_provider_name)
    error_message = "Output workload_identity_provider_name must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.gemini_secret_name != "" && !issensitive(output.gemini_secret_name)
    error_message = "Output gemini_secret_name must be non-empty and non-sensitive."
  }

  assert {
    condition     = google_cloud_run_v2_job.worker.template[0].template[0].service_account == google_service_account.worker.email
    error_message = "Cloud Run Job must execute as the job-scout-worker service account."
  }

  assert {
    condition     = google_cloud_scheduler_job.worker_daily.http_target[0].oauth_token[0].service_account_email == google_service_account.scheduler.email
    error_message = "Cloud Scheduler OAuth token must use the job-scout-scheduler service account."
  }

  assert {
    condition = contains(
      [google_service_account.worker.member, "serviceAccount:${google_service_account.worker.email}"],
      google_secret_manager_secret_iam_member.worker_gemini_secret_accessor.member
    )
    error_message = "Worker secretAccessor binding must target the job-scout-worker service account."
  }

  assert {
    condition = contains(
      [google_service_account.scheduler.member, "serviceAccount:${google_service_account.scheduler.email}"],
      google_cloud_run_v2_job_iam_member.scheduler_worker_invoker.member
    )
    error_message = "Scheduler run.invoker binding must target the job-scout-scheduler service account."
  }

  assert {
    condition = contains(
      [google_service_account.ci.member, "serviceAccount:${google_service_account.ci.email}"],
      google_artifact_registry_repository_iam_member.ci_artifact_writer.member
    )
    error_message = "CI Artifact Registry writer binding must target the job-scout-ci service account."
  }
}
