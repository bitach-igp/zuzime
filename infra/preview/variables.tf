variable "standing" {
  description = "T-1481: plan the one standing instance (APP_ENV=preview at preview.<staging domain>, database preview_app, never dropped) instead of a per-PR stack. Exactly one of standing = true or pr_number set: a standing plan with a pr_number, or a per-PR plan without one, fails."
  type        = bool
  default     = false

  validation {
    condition     = var.standing ? var.pr_number == null : var.pr_number != null
    error_message = "Set exactly one of standing = true (and no pr_number) or pr_number (and standing = false)."
  }
}

variable "pr_number" {
  description = "Pull request number; names every resource and the preview hostname. Null when standing = true (a standing plan with a pr_number fails); required otherwise."
  type        = number
  default     = null

  validation {
    condition     = var.pr_number == null ? true : (var.pr_number >= 1 && var.pr_number <= 48999)
    error_message = "pr_number must be between 1 and 48999 (it becomes an ALB listener-rule priority)."
  }
}

variable "image_tag" {
  description = "Tag of the api and worker images pushed for this PR (pr-<n>-<sha>)."
  type        = string
}

variable "staging_account_id" {
  type = string
}

variable "shared_account_id" {
  type = string
}

variable "region" {
  description = "Previews run in the staging account and follow its region (T-1308)."
  type        = string
  default     = "eu-west-1"
}

variable "assume_role_name" {
  description = "Role assumed in club-staging (the deploy role created by infra/terraform/envs/staging)."
  type        = string
  default     = "zuz-deploy"
}
