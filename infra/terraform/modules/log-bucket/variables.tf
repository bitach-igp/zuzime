variable "name" {
  description = "Globally unique bucket name."
  type        = string
}

variable "retention_days" {
  type    = number
  default = 400
}

variable "access_log_prefixes" {
  description = "The load balancers that deliver access logs here, by their access-log prefix (modules/alb uses its name). Their logs expire after access_log_retention_days; every other log after retention_days (T-2185)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for p in var.access_log_prefixes : can(regex("^[a-z0-9-]+$", p))])
    error_message = "Each access-log prefix is a load balancer's name: lower-case letters, digits and hyphens, not empty and with no slash."
  }
}

variable "access_log_retention_days" {
  type    = number
  default = 30
}

variable "tags" {
  type    = map(string)
  default = {}
}
