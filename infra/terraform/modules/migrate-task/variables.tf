variable "name" {
  description = "Prefix for every resource, e.g. zuz-staging-migrate."
  type        = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  description = "The private subnets the task runs in."
  type        = list(string)
}

variable "vpc_cidr" {
  description = "The VPC range the task may reach on 443 (ECR, Secrets Manager and Logs endpoints)."
  type        = string
}

variable "s3_prefix_list_id" {
  description = "The S3 gateway endpoint's prefix list (module.network.s3_prefix_list_id). ECR serves image layers from S3, at public addresses the VPC-range rule does not cover."
  type        = string

  validation {
    condition     = can(regex("^pl-[0-9a-f]+$", var.s3_prefix_list_id))
    error_message = "s3_prefix_list_id must be a prefix list id (pl-...)."
  }
}

variable "image" {
  description = "The zuz/migrate image with its tag."
  type        = string
}

variable "rds_security_group_id" {
  type = string
}

variable "rds_address" {
  type = string
}

variable "rds_port" {
  type = number
}

variable "database_name" {
  type = string
}

variable "master_secret_arn" {
  description = "The RDS-managed master secret (JSON username and password). The task connects with it to create roles."
  type        = string
}

variable "secrets" {
  description = "Environment variable name to Secrets Manager ARN: the four service-role passwords."
  type        = map(string)
}

variable "rds_kms_key_arn" {
  description = "CMK of the RDS-managed master secret."
  type        = string
}

variable "secret_kms_key_arns" {
  description = "CMKs that encrypt the secrets."
  type        = list(string)
}

variable "log_kms_key_arn" {
  type = string
}

variable "log_retention_days" {
  type    = number
  default = 90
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
