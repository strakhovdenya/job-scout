variable "project_id" {
  description = "Google Cloud project ID that hosts JobScout."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a valid Google Cloud project ID (6-30 characters, lowercase letters, digits and hyphens)."
  }

  validation {
    condition     = !startswith(var.project_id, "demo-")
    error_message = "project_id must not be a Firebase \"demo-\" project; those are reserved for local emulators."
  }
}

variable "region" {
  description = "Primary Google Cloud region. Germany (europe-west3, Frankfurt) is the initial preference; verify service availability and pricing before deployment."
  type        = string
  default     = "europe-west3"

  validation {
    condition     = can(regex("^europe-[a-z]+[0-9]+$", var.region))
    error_message = "region must be a European Google Cloud region, for example europe-west3."
  }
}

variable "environment" {
  description = "Deployment environment name. Only production exists today; staging is reserved for a future isolated project."
  type        = string
  default     = "production"

  validation {
    condition     = contains(["production", "staging"], var.environment)
    error_message = "environment must be either production or staging."
  }
}

variable "worker_image" {
  description = "Container image URI for the Cloud Run Job worker in Artifact Registry. Override with the pushed digest or release tag before live apply."
  type        = string
  default     = "europe-west3-docker.pkg.dev/job-scout-placeholder/job-scout/worker:latest"

  validation {
    condition     = length(trimspace(var.worker_image)) > 0
    error_message = "worker_image must be a non-empty container image reference."
  }
}

variable "web_image" {
  description = "Container image URI for the Cloud Run Service web app in Artifact Registry. Override with the pushed digest or release tag before live apply."
  type        = string
  default     = "europe-west3-docker.pkg.dev/job-scout-placeholder/job-scout/web:latest"

  validation {
    condition     = length(trimspace(var.web_image)) > 0
    error_message = "web_image must be a non-empty container image reference."
  }
}

variable "web_allowed_email" {
  description = "Single Google account email allowed to access the production JobScout web inbox (JOBSCOUT_ALLOWED_EMAIL)."
  type        = string
  default     = "owner@example.com"

  validation {
    condition     = can(regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$", trimspace(var.web_allowed_email)))
    error_message = "web_allowed_email must be a valid email address with no spaces."
  }
}

variable "github_repository" {
  description = "GitHub repository slug (owner/repo) allowed to exchange OIDC tokens via Workload Identity Federation."
  type        = string
  default     = "strakhovdenya/job-scout"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must be a valid owner/repo slug containing a single slash and no spaces."
  }
}

variable "ai_max_requests_per_run" {
  description = "Maximum AI provider requests allowed per Cloud Run Job execution (JOBSCOUT_AI_MAX_REQUESTS_PER_RUN)."
  type        = number
  default     = 1000

  validation {
    condition     = var.ai_max_requests_per_run >= 1 && var.ai_max_requests_per_run <= 2000 && floor(var.ai_max_requests_per_run) == var.ai_max_requests_per_run
    error_message = "ai_max_requests_per_run must be an integer between 1 and 2000."
  }
}

variable "ai_max_tokens_per_run" {
  description = "Maximum AI tokens allowed per Cloud Run Job execution (JOBSCOUT_AI_MAX_TOKENS_PER_RUN)."
  type        = number
  default     = 6000000

  validation {
    condition     = var.ai_max_tokens_per_run >= 1000 && var.ai_max_tokens_per_run <= 10000000 && floor(var.ai_max_tokens_per_run) == var.ai_max_tokens_per_run
    error_message = "ai_max_tokens_per_run must be an integer between 1000 and 10000000."
  }
}

variable "screening_tpm" {
  description = "Screening rate-limit pacer TPM budget (JOBSCOUT_SCREENING_TPM), kept below Decisions API Free Tier 50K TPM."
  type        = number
  default     = 45000

  validation {
    condition     = var.screening_tpm >= 1000 && var.screening_tpm <= 1000000 && floor(var.screening_tpm) == var.screening_tpm
    error_message = "screening_tpm must be an integer between 1000 and 1000000."
  }
}

variable "screening_rpm" {
  description = "Screening rate-limit pacer RPM budget (JOBSCOUT_SCREENING_RPM)."
  type        = number
  default     = 8

  validation {
    condition     = var.screening_rpm >= 1 && var.screening_rpm <= 600 && floor(var.screening_rpm) == var.screening_rpm
    error_message = "screening_rpm must be an integer between 1 and 600."
  }
}

variable "worker_config_doc" {
  description = "Single-segment document ID under workerConfig/ read by the production worker (JOBSCOUT_WORKER_CONFIG_DOC)."
  type        = string
  default     = "active"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9_-]{0,63}$", var.worker_config_doc))
    error_message = "worker_config_doc must be a single lowercase slug matching ^[a-z0-9][a-z0-9_-]{0,63}$."
  }
}

variable "worker_deadline_ms" {
  description = "Wall-clock execution deadline in milliseconds passed to the worker (JOBSCOUT_WORKER_DEADLINE_MS), kept below Cloud Run 2400s timeout for graceful exit."
  type        = number
  default     = 2280000

  validation {
    condition     = var.worker_deadline_ms >= 60000 && var.worker_deadline_ms <= 3300000 && floor(var.worker_deadline_ms) == var.worker_deadline_ms
    error_message = "worker_deadline_ms must be an integer between 60000 and 3300000."
  }
}

variable "worker_schedule" {
  description = "Cron schedule (5-field) for the daily Cloud Scheduler trigger."
  type        = string
  default     = "0 7 * * *"

  validation {
    condition     = can(regex("^\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+$", trimspace(var.worker_schedule)))
    error_message = "worker_schedule must be a non-blank 5-field cron expression."
  }
}

variable "worker_schedule_timezone" {
  description = "IANA timezone name used by Cloud Scheduler for worker_schedule."
  type        = string
  default     = "Europe/Berlin"

  validation {
    condition     = length(trimspace(var.worker_schedule_timezone)) > 0
    error_message = "worker_schedule_timezone must be a non-blank IANA timezone."
  }
}

variable "scheduler_paused" {
  description = "Whether the daily Cloud Scheduler job starts paused until owner verification."
  type        = bool
  default     = true
}

variable "artifact_registry_keep_count" {
  description = "Number of most recent tagged Docker image versions to retain in Artifact Registry."
  type        = number
  default     = 2

  validation {
    condition     = var.artifact_registry_keep_count >= 1 && var.artifact_registry_keep_count <= 5 && floor(var.artifact_registry_keep_count) == var.artifact_registry_keep_count
    error_message = "artifact_registry_keep_count must be an integer between 1 and 5."
  }
}
