variable "name" {
  type = string
}

variable "cluster_arn" {
  type = string
}

variable "cluster_name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  description = "Private subnets for the tasks."
  type        = list(string)
}

variable "image" {
  description = "Full image reference including tag or digest."
  type        = string
}

variable "command" {
  description = "Optional container command override (e.g. the jit entrypoint on the api image)."
  type        = list(string)
  default     = null
}

variable "container_port" {
  type    = number
  default = 3000
}

variable "cpu" {
  description = "Task CPU units (1024 = 1 vCPU)."
  type        = number
  default     = 1024
}

variable "memory" {
  description = "Task memory in MiB."
  type        = number
  default     = 2048
}

variable "desired_count" {
  type    = number
  default = 2
}

variable "min_capacity" {
  type    = number
  default = 2
}

variable "max_capacity" {
  type    = number
  default = 8
}

variable "cpu_target_percent" {
  type    = number
  default = 60
}

variable "environment" {
  description = "Plain environment variables. Never put a secret here; use `secrets`."
  type        = map(string)
  default     = {}
}

variable "secrets" {
  description = "Env var name -> Secrets Manager ARN (optionally with :json-key:: suffix)."
  type        = map(string)
  default     = {}
}

variable "secret_kms_key_arns" {
  description = "CMKs the execution role must decrypt to read `secrets`."
  type        = list(string)
  default     = []
}

variable "task_policy_json" {
  description = "Inline IAM policy for the task (application) role."
  type        = string
  default     = null
}

variable "database_access" {
  description = "Whether the tasks reach the database on 5432 (T-1543). This bool, not database_security_group_id, decides whether the Postgres egress rule exists: callers pass the id of a security group made in the same apply, which is unknown at plan time, and Terraform cannot plan a count that depends on an unknown value. True exactly when database_security_group_id is given."
  type        = bool
  default     = false
}

variable "database_security_group_id" {
  description = "RDS security group the tasks may reach on 5432. May be unknown at plan time (a first apply); required when database_access is true and refused when it is false."
  type        = string
  default     = null

  # An unknown id (a first apply) makes this condition unknown, which a plan defers; a known id is checked against the bool at once.
  validation {
    condition     = var.database_access == (var.database_security_group_id != null)
    error_message = "database_access must be true exactly when database_security_group_id is given (T-1543)."
  }
}

variable "readonly_root_filesystem" {
  description = "Mount the container root read-only. Turn off only for an image that must write outside a volume."
  type        = bool
  default     = true
}

variable "log_kms_key_arn" {
  type = string
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "ingress" {
  description = "ALB attachment; null for workers without inbound traffic."
  type = object({
    listener_arn          = string
    alb_security_group_id = string
    host_headers          = list(string)
    path_patterns         = optional(list(string), [])
    priority              = number
    health_check_path     = optional(string, "/healthz")
  })
  default = null
}

variable "security_group_name" {
  description = "T-1544: name of the tasks' security group; null means var.name. EC2 allows one group per name in a VPC, so a service whose name is also a load balancer's (modules/alb names its group var.name) passes its own."
  type        = string
  default     = null
}

variable "internal_target_group" {
  description = "T-1544: a second target group for an internal load balancer that also forwards to this service (a target group has one load balancer), with its own health check path; the service registers in both. Needs ingress. The caller adds the listener rule on the internal ALB, pointing at output internal_target_group_arn, and the security group rule admitting that ALB."
  type = object({
    health_check_path = optional(string, "/healthz")
  })
  default = null

  validation {
    condition     = var.internal_target_group == null || var.ingress != null
    error_message = "internal_target_group needs ingress: the service must have a public attachment for a second one to sit beside (T-1544)."
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "permissions_boundary_arn" {
  description = "T-0076 (T-0019): ARN of the IAM policy set as the permissions boundary of every role this module creates; null for none. T-0039 creates staging's zuz-deploy-boundary and passes it."
  type        = string
  default     = null

  validation {
    condition     = var.permissions_boundary_arn == null || can(regex("^arn:[a-z-]+:iam::[0-9]{12}:policy/.+$", var.permissions_boundary_arn))
    error_message = "permissions_boundary_arn must be null or an IAM policy ARN (arn:<partition>:iam::<12-digit account>:policy/<name>)."
  }
}
