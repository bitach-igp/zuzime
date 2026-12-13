terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
    null = {
      source  = "hashicorp/null"
      version = "~> 3.2"
    }
  }

  # Partial configuration: backend.hcl plus `-backend-config="key=preview/pr-<n>.tfstate"`
  # passed by .github/workflows/preview.yml so each PR has its own state (the standing instance, T-1482, uses preview/app.tfstate).
  # >= 1.9: the standing validation reads another variable (T-1481).
  backend "s3" {}
}
