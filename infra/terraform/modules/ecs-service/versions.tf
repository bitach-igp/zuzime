terraform {
  required_version = ">= 1.9" # T-1543: database_security_group_id's validation refers to var.database_access (cross-variable validation, Terraform 1.9)
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}
