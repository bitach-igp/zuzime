variable "name" {
  type = string
}

variable "cidr" {
  description = "VPC CIDR; must be at least a /20 so the nine /20-relative subnets fit (use a /16)."
  type        = string
  default     = "10.0.0.0/16"
}

variable "availability_zones" {
  description = "Exactly three AZs in the provider region."
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b", "us-east-1c"]

  validation {
    condition     = length(var.availability_zones) == 3
    error_message = "The spec requires three availability zones."
  }
}

variable "single_nat_gateway" {
  description = "One NAT gateway for all AZs (staging cost saving) instead of one per AZ."
  type        = bool
  default     = false
}

variable "interface_endpoints" {
  description = "Interface endpoint service names."
  type        = list(string)
  default     = ["secretsmanager", "kms", "ecr.api", "ecr.dkr", "logs"]
}

variable "log_kms_key_arn" {
  description = "CMK for the flow-log CloudWatch log group."
  type        = string
}

variable "flow_log_retention_days" {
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
