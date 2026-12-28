terraform {
  required_version = ">= 1.17.0, < 2.0.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  # Opt-in partial GCS backend. Pass -backend-config=backend.hcl for real deployments;
  # offline CI uses terraform init -backend=false -input=false. See README.md.
  backend "gcs" {}
}
