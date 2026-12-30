# Offline tests: the mocked provider never contacts Google Cloud and needs no credentials.
mock_provider "google" {}

variables {
  project_id = "job-scout-prod"
}

run "accepts_valid_production_configuration" {
  command = plan

  assert {
    condition     = var.region == "europe-west3"
    error_message = "The default region must be europe-west3."
  }
}

run "rejects_emulator_demo_project" {
  command = plan

  variables {
    project_id = "demo-job-scout"
  }

  expect_failures = [var.project_id]
}

run "rejects_non_european_region" {
  command = plan

  variables {
    region = "us-central1"
  }

  expect_failures = [var.region]
}

run "rejects_unknown_environment" {
  command = plan

  variables {
    environment = "dev"
  }

  expect_failures = [var.environment]
}

run "accepts_phase1_defaults" {
  command = plan

  assert {
    condition     = var.github_repository == "strakhovdenya/job-scout"
    error_message = "Default github_repository must be strakhovdenya/job-scout."
  }

  assert {
    condition     = var.ai_max_requests_per_run == 1000
    error_message = "Default ai_max_requests_per_run must be 1000."
  }

  assert {
    condition     = var.ai_max_tokens_per_run == 6000000
    error_message = "Default ai_max_tokens_per_run must be 6000000."
  }

  assert {
    condition     = var.screening_tpm == 45000
    error_message = "Default screening_tpm must be 45000."
  }

  assert {
    condition     = var.screening_rpm == 8
    error_message = "Default screening_rpm must be 8."
  }

  assert {
    condition     = var.worker_config_doc == "active"
    error_message = "Default worker_config_doc must be active."
  }

  assert {
    condition     = var.worker_deadline_ms == 2280000
    error_message = "Default worker_deadline_ms must be 2280000."
  }

  assert {
    condition     = var.worker_schedule == "0 7 * * *"
    error_message = "Default worker_schedule must be 0 7 * * *."
  }

  assert {
    condition     = var.worker_schedule_timezone == "Europe/Berlin"
    error_message = "Default worker_schedule_timezone must be Europe/Berlin."
  }

  assert {
    condition     = var.scheduler_paused == true
    error_message = "Default scheduler_paused must be true."
  }

  assert {
    condition     = var.artifact_registry_keep_count == 2
    error_message = "Default artifact_registry_keep_count must be 2."
  }
}

run "rejects_worker_config_doc_with_slash" {
  command = plan

  variables {
    worker_config_doc = "workerConfig/active"
  }

  expect_failures = [var.worker_config_doc]
}

run "rejects_worker_config_doc_with_backslash" {
  command = plan

  variables {
    worker_config_doc = "workerConfig\\active"
  }

  expect_failures = [var.worker_config_doc]
}

run "rejects_worker_config_doc_with_double_dot" {
  command = plan

  variables {
    worker_config_doc = "..active"
  }

  expect_failures = [var.worker_config_doc]
}

run "rejects_worker_config_doc_with_spaces" {
  command = plan

  variables {
    worker_config_doc = "active doc"
  }

  expect_failures = [var.worker_config_doc]
}

run "rejects_worker_config_doc_with_uppercase" {
  command = plan

  variables {
    worker_config_doc = "Active"
  }

  expect_failures = [var.worker_config_doc]
}

run "rejects_ai_max_requests_per_run_zero" {
  command = plan

  variables {
    ai_max_requests_per_run = 0
  }

  expect_failures = [var.ai_max_requests_per_run]
}

run "rejects_ai_max_requests_per_run_above_limit" {
  command = plan

  variables {
    ai_max_requests_per_run = 2001
  }

  expect_failures = [var.ai_max_requests_per_run]
}

run "rejects_ai_max_tokens_per_run_below_minimum" {
  command = plan

  variables {
    ai_max_tokens_per_run = 999
  }

  expect_failures = [var.ai_max_tokens_per_run]
}

run "rejects_ai_max_tokens_per_run_above_limit" {
  command = plan

  variables {
    ai_max_tokens_per_run = 10000001
  }

  expect_failures = [var.ai_max_tokens_per_run]
}

run "rejects_worker_deadline_ms_below_minimum" {
  command = plan

  variables {
    worker_deadline_ms = 59999
  }

  expect_failures = [var.worker_deadline_ms]
}

run "rejects_worker_deadline_ms_above_limit" {
  command = plan

  variables {
    worker_deadline_ms = 3300001
  }

  expect_failures = [var.worker_deadline_ms]
}

run "rejects_artifact_registry_keep_count_zero" {
  command = plan

  variables {
    artifact_registry_keep_count = 0
  }

  expect_failures = [var.artifact_registry_keep_count]
}

run "rejects_artifact_registry_keep_count_above_limit" {
  command = plan

  variables {
    artifact_registry_keep_count = 6
  }

  expect_failures = [var.artifact_registry_keep_count]
}

run "rejects_github_repository_missing_slash" {
  command = plan

  variables {
    github_repository = "job-scout"
  }

  expect_failures = [var.github_repository]
}

run "rejects_github_repository_with_spaces" {
  command = plan

  variables {
    github_repository = "strakhovdenya/job scout"
  }

  expect_failures = [var.github_repository]
}

run "rejects_github_repository_with_extra_segments" {
  command = plan

  variables {
    github_repository = "strakhovdenya/job-scout/extra"
  }

  expect_failures = [var.github_repository]
}

run "rejects_blank_worker_schedule" {
  command = plan

  variables {
    worker_schedule = "   "
  }

  expect_failures = [var.worker_schedule]
}

run "rejects_blank_worker_schedule_timezone" {
  command = plan

  variables {
    worker_schedule_timezone = "   "
  }

  expect_failures = [var.worker_schedule_timezone]
}
