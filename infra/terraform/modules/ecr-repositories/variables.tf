variable "release_apps" {
  description = "Apps with a release repository, <release_prefix>/<app> (e.g. api, worker, admin, console, migrate)."
  type        = set(string)
}

variable "preview_apps" {
  description = "Apps with a pull-request preview repository, <preview_prefix>/<app> (e.g. api, worker, admin)."
  type        = set(string)
}

variable "release_prefix" {
  description = "Name prefix of the release repositories. The registry's enhanced-scanning filter in envs/shared matches it."
  type        = string
  default     = "zuz"
}

variable "preview_prefix" {
  description = "Name prefix of the preview repositories. Must differ from release_prefix so the two sets never share a repository."
  type        = string
  default     = "zuz-preview"

  validation {
    condition     = var.preview_prefix != var.release_prefix
    error_message = "preview_prefix must differ from release_prefix."
  }
}

variable "standing_apps" {
  description = "T-1534: apps with a standing-preview repository, <standing_prefix>/<app> (api, worker). Empty (default): none, as in the replica."
  type        = set(string)
  default     = []
}

variable "standing_prefix" {
  description = "T-1534: name prefix of the standing-preview repositories. Must differ from release_prefix and preview_prefix, so no two sets share a repository."
  type        = string
  default     = "zuz-preview-standing"

  validation {
    condition     = var.standing_prefix != var.release_prefix && var.standing_prefix != var.preview_prefix
    error_message = "standing_prefix must differ from release_prefix and preview_prefix."
  }
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key that encrypts every repository."
  type        = string
}

variable "release_pull_account_ids" {
  description = "Accounts (staging and prod) whose principals may pull release images."
  type        = list(string)

  validation {
    condition     = alltrue([for id in var.release_pull_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "Every release pull account id must be 12 digits."
  }
}

variable "preview_pull_account_ids" {
  description = "Accounts (staging only) whose principals may pull preview images. Prod must never be listed."
  type        = list(string)

  validation {
    condition     = alltrue([for id in var.preview_pull_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "Every preview pull account id must be 12 digits."
  }
}

variable "release_pull_principal_patterns" {
  description = "ArnLike patterns of the roles in the release pull accounts that may pull release images (the staging and prod ECS task execution roles, the prod pipeline's verify role). Each names a role in one of release_pull_account_ids."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for p in var.release_pull_principal_patterns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/*-]+$", p)) && !can(regex(":role/[*/]*$", p))])
    error_message = "Every release pull pattern must be arn:<partition>:iam::<12 digits>:role/<name pattern>, and not every role (role/*)."
  }

  validation {
    condition     = alltrue([for p in var.release_pull_principal_patterns : contains(var.release_pull_account_ids, split(":", p)[4])])
    error_message = "Every release pull pattern must name a role in one of release_pull_account_ids."
  }

  validation {
    condition     = length(var.release_pull_account_ids) == 0 || length(var.release_pull_principal_patterns) > 0
    error_message = "Release pull accounts need at least one pull principal pattern: the pull Allow is narrowed to them."
  }
}

variable "preview_pull_principal_patterns" {
  description = "ArnLike patterns of the roles in the preview pull account (staging) that may pull preview images (the preview stacks' ECS task execution roles). Each names a role in one of preview_pull_account_ids."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for p in var.preview_pull_principal_patterns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/*-]+$", p)) && !can(regex(":role/[*/]*$", p))])
    error_message = "Every preview pull pattern must be arn:<partition>:iam::<12 digits>:role/<name pattern>, and not every role (role/*)."
  }

  validation {
    condition     = alltrue([for p in var.preview_pull_principal_patterns : contains(var.preview_pull_account_ids, split(":", p)[4])])
    error_message = "Every preview pull pattern must name a role in one of preview_pull_account_ids: prod roles can never pull a preview image."
  }

  validation {
    condition     = length(var.preview_pull_account_ids) == 0 || length(var.preview_pull_principal_patterns) > 0
    error_message = "Preview pull accounts need at least one pull principal pattern: the pull Allow is narrowed to them."
  }
}

variable "release_describe_principal_patterns" {
  description = "Roles that may also describe release images (ecr:DescribeImages; T-1282): the prod pipeline's verify role, whose Verify checks that every release image exists. Each must also be one of release_pull_principal_patterns and none of preview_pull_principal_patterns, and names one role exactly (no wildcard): the ECS execution roles only pull. Empty: no describe statement."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for p in var.release_describe_principal_patterns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", p))])
    error_message = "Every release describe pattern must be arn:<partition>:iam::<12 digits>:role/<name>, naming one role exactly (no * or ?)."
  }

  validation {
    condition     = alltrue([for p in var.release_describe_principal_patterns : contains(var.release_pull_principal_patterns, p)])
    error_message = "Every release describe pattern must also be one of release_pull_principal_patterns."
  }

  validation {
    condition     = alltrue([for p in var.release_describe_principal_patterns : !contains(var.preview_pull_principal_patterns, p)])
    error_message = "No release describe pattern may be a preview pull pattern."
  }
}

variable "release_pusher_role_arns" {
  description = "IAM roles that alone may push to (and delete from) the release repositories: the release role (T-0086)."
  type        = list(string)

  validation {
    condition     = length(var.release_pusher_role_arns) > 0
    error_message = "At least one release pusher role is required: an empty list would leave the push Deny with no exception."
  }

  validation {
    condition     = alltrue([for arn in var.release_pusher_role_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "Every release pusher must be an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)."
  }
}

variable "preview_pusher_role_arns" {
  description = "IAM roles that alone may push to (and delete from) the preview repositories: the non-prod CI role. Never a release pusher. May be empty only when preview_apps is empty (the replica, T-1319)."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.preview_apps) == 0 || length(var.preview_pusher_role_arns) > 0
    error_message = "At least one preview pusher role is required when there are preview apps: an empty list would leave the push Deny with no exception."
  }

  validation {
    condition     = alltrue([for arn in var.preview_pusher_role_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "Every preview pusher must be an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)."
  }

  validation {
    condition     = length(setintersection(toset(var.preview_pusher_role_arns), toset(var.release_pusher_role_arns))) == 0
    error_message = "A role may not push to both sets: a release pusher must not also be a preview pusher."
  }
}

variable "standing_pusher_role_arns" {
  description = "T-1534: IAM roles that alone may push to (and delete from) the standing-preview repositories: the standing preview's own role (zuz-github-preview-app). Never a release or preview pusher: the pull-request role must not be able to plant a standing-<sha> tag. May be empty only when standing_apps is empty."
  type        = list(string)
  default     = []

  validation {
    condition     = length(var.standing_apps) == 0 || length(var.standing_pusher_role_arns) > 0
    error_message = "At least one standing pusher role is required when there are standing apps: an empty list would leave the push Deny with no exception."
  }

  validation {
    condition     = alltrue([for arn in var.standing_pusher_role_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "Every standing pusher must be an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)."
  }

  validation {
    condition     = length(setintersection(toset(var.standing_pusher_role_arns), toset(concat(var.release_pusher_role_arns, var.preview_pusher_role_arns)))) == 0
    error_message = "A role may not push to the standing set and another set: a release or preview pusher (zuz-github-ci) must not also be a standing pusher."
  }
}

variable "replication_principal_arns" {
  description = "T-1319, the replica instance only: roles excepted from the release push Deny for ecr:ReplicateImage alone (the registry's replication service-linked role, which no zuz-* pattern names); every other push action stays denied to them. A separate list from release_pusher_role_arns, so the pusher check (every pusher matches denied_admin_principal_pattern) is not loosened. Empty (default): the policy is exactly the single push Deny."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for arn in var.replication_principal_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/aws-service-role/replication\\.ecr\\.amazonaws\\.com/AWSServiceRoleForECRReplication$", arn))])
    error_message = "Every replication principal must be the registry's replication service-linked role (arn:<partition>:iam::<account>:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication)."
  }

  validation {
    condition     = length(setintersection(toset(var.replication_principal_arns), toset(concat(var.release_pusher_role_arns, var.preview_pusher_role_arns, var.standing_pusher_role_arns)))) == 0
    error_message = "A replication principal is not also a pusher."
  }
}

variable "denied_admin_principal_pattern" {
  description = "ArnLike pattern of the roles that may never change a repository's policy, lifecycle or mutability, nor delete it (in club-shared arn:<partition>:iam::<shared account>:role/zuz-*). The identity that applies the root must NOT match it."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+\\*$", var.denied_admin_principal_pattern))
    error_message = "denied_admin_principal_pattern must be arn:<partition>:iam::<12 digits>:role/<prefix>* with a non-empty prefix and one trailing *."
  }
}

variable "tags" {
  description = "Tags for every repository."
  type        = map(string)
  default     = {}
}
