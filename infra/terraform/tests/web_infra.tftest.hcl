# Offline tests for M4 Slice C (AC-M4-5): apps/web Cloud Run Service infrastructure.
# The mocked Google provider never contacts Google Cloud and needs no credentials.
mock_provider "google" {}

variables {
  project_id = "job-scout-prod"
}

run "accepts_web_defaults" {
  command = plan

  assert {
    condition     = length(trimspace(var.web_image)) > 0
    error_message = "Default web_image must be a non-empty container image reference."
  }

  assert {
    condition     = can(regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$", trimspace(var.web_allowed_email)))
    error_message = "Default web_allowed_email must be a valid placeholder email address."
  }
}

run "rejects_blank_web_image" {
  command = plan

  variables {
    web_image = "   "
  }

  expect_failures = [var.web_image]
}

run "rejects_blank_web_allowed_email" {
  command = plan

  variables {
    web_allowed_email = "   "
  }

  expect_failures = [var.web_allowed_email]
}

run "rejects_invalid_web_allowed_email_without_at" {
  command = plan

  variables {
    web_allowed_email = "not-an-email"
  }

  expect_failures = [var.web_allowed_email]
}

run "rejects_web_allowed_email_with_spaces" {
  command = plan

  variables {
    web_allowed_email = "owner @example.com"
  }

  expect_failures = [var.web_allowed_email]
}

run "provisions_web_auth_secret_containers_without_plaintext_versions" {
  command = plan

  assert {
    condition     = google_secret_manager_secret.auth_secret.secret_id == "auth-secret"
    error_message = "Secret Manager container for AUTH_SECRET must have secret_id = auth-secret."
  }

  assert {
    condition     = length(google_secret_manager_secret.auth_secret.replication) == 1
    error_message = "auth-secret must configure a replication policy."
  }

  assert {
    condition     = google_secret_manager_secret.auth_google_id.secret_id == "auth-google-id"
    error_message = "Secret Manager container for AUTH_GOOGLE_ID must have secret_id = auth-google-id."
  }

  assert {
    condition     = length(google_secret_manager_secret.auth_google_id.replication) == 1
    error_message = "auth-google-id must configure a replication policy."
  }

  assert {
    condition     = google_secret_manager_secret.auth_google_secret.secret_id == "auth-google-secret"
    error_message = "Secret Manager container for AUTH_GOOGLE_SECRET must have secret_id = auth-google-secret."
  }

  assert {
    condition     = length(google_secret_manager_secret.auth_google_secret.replication) == 1
    error_message = "auth-google-secret must configure a replication policy."
  }
}

run "enforces_dedicated_least_privilege_web_iam" {
  command = plan

  assert {
    condition     = google_service_account.web.account_id == "job-scout-web"
    error_message = "Web runtime service account_id must be job-scout-web."
  }

  assert {
    condition     = google_project_iam_member.web_firestore.role == "roles/datastore.user"
    error_message = "Web service account must be granted roles/datastore.user."
  }

  assert {
    condition     = google_project_iam_member.web_logging.role == "roles/logging.logWriter"
    error_message = "Web service account must be granted roles/logging.logWriter."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.web_auth_secret_accessor.secret_id == google_secret_manager_secret.auth_secret.secret_id &&
      google_secret_manager_secret_iam_member.web_auth_secret_accessor.role == "roles/secretmanager.secretAccessor"
    )
    error_message = "Web secretAccessor binding for auth-secret must be scoped at resource level."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.web_auth_google_id_accessor.secret_id == google_secret_manager_secret.auth_google_id.secret_id &&
      google_secret_manager_secret_iam_member.web_auth_google_id_accessor.role == "roles/secretmanager.secretAccessor"
    )
    error_message = "Web secretAccessor binding for auth-google-id must be scoped at resource level."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.web_auth_google_secret_accessor.secret_id == google_secret_manager_secret.auth_google_secret.secret_id &&
      google_secret_manager_secret_iam_member.web_auth_google_secret_accessor.role == "roles/secretmanager.secretAccessor"
    )
    error_message = "Web secretAccessor binding for auth-google-secret must be scoped at resource level."
  }

  assert {
    condition     = google_service_account_iam_member.ci_web_act_as.role == "roles/iam.serviceAccountUser"
    error_message = "CI deployer must be granted roles/iam.serviceAccountUser on the web service account."
  }

  assert {
    condition = (
      google_cloud_run_v2_service_iam_member.web_public_invoker.name == google_cloud_run_v2_service.web.name &&
      google_cloud_run_v2_service_iam_member.web_public_invoker.location == var.region &&
      google_cloud_run_v2_service_iam_member.web_public_invoker.role == "roles/run.invoker" &&
      google_cloud_run_v2_service_iam_member.web_public_invoker.member == "allUsers"
    )
    error_message = "Cloud Run Service must expose public HTTP invoker (allUsers) for app-layer Google OAuth."
  }
}

run "configures_free_tier_cloud_run_web_service_and_production_env" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.web.name == "job-scout-web"
    error_message = "Cloud Run Service name must be job-scout-web."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.location == var.region
    error_message = "Cloud Run Service location must match var.region."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.ingress == "INGRESS_TRAFFIC_ALL"
    error_message = "Cloud Run Service must use INGRESS_TRAFFIC_ALL for app-layer OAuth without paid Load Balancer/IAP."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].scaling[0].min_instance_count == 0
    error_message = "Cloud Run Service min_instance_count must be 0 (scale to zero, mandatory Free Tier invariant)."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].scaling[0].max_instance_count == 2
    error_message = "Cloud Run Service max_instance_count must be capped at 2."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].containers[0].resources[0].limits["cpu"] == "1"
    error_message = "Cloud Run Service container CPU limit must be 1."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].containers[0].resources[0].limits["memory"] == "512Mi"
    error_message = "Cloud Run Service container memory limit must be 512Mi."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].containers[0].resources[0].cpu_idle == true
    error_message = "Cloud Run Service must use request-based billing (cpu_idle = true)."
  }

  assert {
    condition = alltrue([
      for k, expected in {
        JOBSCOUT_ENV                     = "production"
        JOBSCOUT_PROVIDER_MODE           = "live_integration"
        GOOGLE_CLOUD_PROJECT             = var.project_id
        JOBSCOUT_AI_MAX_REQUESTS_PER_RUN = tostring(var.ai_max_requests_per_run)
        JOBSCOUT_AI_MAX_TOKENS_PER_RUN   = tostring(var.ai_max_tokens_per_run)
        JOBSCOUT_ALLOWED_EMAIL           = var.web_allowed_email
        } : anytrue([
          for e in google_cloud_run_v2_service.web.template[0].containers[0].env :
          e.name == k && e.value == expected
      ])
    ])
    error_message = "Cloud Run Service must set all required production runtime and allowlist environment variables."
  }

  assert {
    condition = alltrue([
      for env_name, secret_id in {
        AUTH_SECRET        = google_secret_manager_secret.auth_secret.secret_id
        AUTH_GOOGLE_ID     = google_secret_manager_secret.auth_google_id.secret_id
        AUTH_GOOGLE_SECRET = google_secret_manager_secret.auth_google_secret.secret_id
        } : anytrue([
          for e in google_cloud_run_v2_service.web.template[0].containers[0].env :
          e.name == env_name &&
          (e.value == null || e.value == "") &&
          length(e.value_source) == 1 &&
          length(e.value_source[0].secret_key_ref) == 1 &&
          e.value_source[0].secret_key_ref[0].secret == secret_id &&
          e.value_source[0].secret_key_ref[0].version != ""
      ])
    ])
    error_message = "AUTH_SECRET, AUTH_GOOGLE_ID, and AUTH_GOOGLE_SECRET must be injected via secret_key_ref with no plaintext value."
  }

  assert {
    condition = alltrue([
      for e in google_cloud_run_v2_service.web.template[0].containers[0].env :
      !contains(["JOBSCOUT_MOCK_AUTH", "FIRESTORE_EMULATOR_HOST", "GEMINI_API_KEY"], e.name)
    ])
    error_message = "Cloud Run Service must never set JOBSCOUT_MOCK_AUTH, FIRESTORE_EMULATOR_HOST, or GEMINI_API_KEY."
  }
}

run "propagates_region_and_web_variable_overrides" {
  command = plan

  variables {
    region            = "europe-west1"
    web_allowed_email = "candidate@example.org"
    web_image         = "europe-west1-docker.pkg.dev/job-scout-prod/job-scout/web:v1"
  }

  assert {
    condition     = google_cloud_run_v2_service.web.location == "europe-west1" && google_cloud_run_v2_service_iam_member.web_public_invoker.location == "europe-west1"
    error_message = "Web Cloud Run Service and its IAM binding must honor var.region overrides."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].containers[0].image == "europe-west1-docker.pkg.dev/job-scout-prod/job-scout/web:v1"
    error_message = "Web Cloud Run Service container image must honor var.web_image overrides."
  }

  assert {
    condition = anytrue([
      for e in google_cloud_run_v2_service.web.template[0].containers[0].env :
      e.name == "JOBSCOUT_ALLOWED_EMAIL" && e.value == "candidate@example.org"
    ])
    error_message = "JOBSCOUT_ALLOWED_EMAIL env var must honor var.web_allowed_email overrides."
  }
}

run "exposes_non_sensitive_web_outputs_and_identity_wiring" {
  command = apply

  assert {
    condition     = output.web_service_name != "" && !issensitive(output.web_service_name)
    error_message = "Output web_service_name must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.web_service_url != "" && !issensitive(output.web_service_url)
    error_message = "Output web_service_url must be non-empty and non-sensitive."
  }

  assert {
    condition     = output.web_service_account_email != "" && !issensitive(output.web_service_account_email)
    error_message = "Output web_service_account_email must be non-empty and non-sensitive."
  }

  assert {
    condition     = google_cloud_run_v2_service.web.template[0].service_account == google_service_account.web.email
    error_message = "Cloud Run Service must execute as the dedicated job-scout-web service account."
  }

  assert {
    condition     = google_service_account.web.email != google_service_account.worker.email
    error_message = "Web service account must be distinct from the worker service account."
  }

  assert {
    condition = alltrue([
      for member in [
        google_project_iam_member.web_firestore.member,
        google_project_iam_member.web_logging.member,
        google_secret_manager_secret_iam_member.web_auth_secret_accessor.member,
        google_secret_manager_secret_iam_member.web_auth_google_id_accessor.member,
        google_secret_manager_secret_iam_member.web_auth_google_secret_accessor.member,
        ] : contains(
        [google_service_account.web.member, "serviceAccount:${google_service_account.web.email}"],
        member,
      ) && member != "allUsers" && member != "allAuthenticatedUsers"
    ])
    error_message = "All web Firestore, logging, and Secret Manager IAM bindings must target only job-scout-web and never allUsers."
  }

  assert {
    condition = contains(
      [google_service_account.ci.member, "serviceAccount:${google_service_account.ci.email}"],
      google_service_account_iam_member.ci_web_act_as.member,
    )
    error_message = "CI web actAs binding must target the job-scout-ci service account."
  }
}
