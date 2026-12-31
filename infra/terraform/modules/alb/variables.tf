variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "vpc_cidr" {
  type = string
}

variable "subnet_ids" {
  description = "Public subnets for an internet-facing ALB, private subnets for an internal one."
  type        = list(string)
}

variable "internal" {
  type    = bool
  default = false
}

variable "allowed_security_group_ids" {
  description = "Internal ALB only. When non-empty, replaces the VPC-CIDR ingress: only these security groups may connect (T-0069). An empty list on an internal ALB reverts to the VPC-wide rule, which admits everything inside the VPC."
  type        = list(string)
  default     = []
}

variable "certificate_arn" {
  type = string
}

variable "access_logs_bucket" {
  description = "S3 bucket (SSE-S3, ELB log delivery policy) for access logs."
  type        = string
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "webhook_listener" {
  description = "Dedicated provider-webhook listener; null disables it."
  type = object({
    port          = optional(number, 8443)
    allowed_cidrs = list(string)
  })
  default = null
}

variable "managed_rule_groups" {
  type = list(string)
  default = [
    "AWSManagedRulesCommonRuleSet",
    "AWSManagedRulesKnownBadInputsRuleSet",
    "AWSManagedRulesAmazonIpReputationList",
  ]
}

variable "large_body_routes" {
  description = <<-EOT
    The routes allowed past the common rule set's SizeRestrictions_BODY (bodies over 8 KB): a POST (or the named method) to a host and a path.
    `host` is the exact lowercase Host header; `path_regex` is a full-match RE2 expression on the URI path; `method` defaults to POST.
    An empty list (the default) keeps the rule blocking everywhere. A request passes only when its host, its method for that host and its path
    for that host and method all belong to one listed route (an OR over the routes, never a mix of two); every other route still blocks
    oversized bodies. T-1500: a list, because the admin host's legal-text proposals join the roster import on the public ALB.
  EOT
  type = list(object({
    host       = string
    path_regex = string
    method     = optional(string, "POST")
  }))
  default = []

  validation {
    condition     = length(distinct([for r in var.large_body_routes : lower(r.host)])) <= 8 && length(distinct([for r in var.large_body_routes : "${lower(r.host)} ${r.method}"])) <= 20
    error_message = "At most 8 exempt hosts and 20 host and method pairs (the WAF rule priorities are laid out for that)."
  }

  validation {
    condition     = alltrue([for k in distinct([for r in var.large_body_routes : "${lower(r.host)} ${r.method}"]) : length(join("|", [for r in var.large_body_routes : "(${r.path_regex})" if "${lower(r.host)} ${r.method}" == k])) <= 200])
    error_message = "The path expressions of one host and method must join into at most 200 characters (the WAF regular expression limit)."
  }

  validation {
    condition     = alltrue([for r in var.large_body_routes : can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$", r.host))])
    error_message = "large_body_routes[*].host must be a lower-case DNS name: labels of letters, digits and hyphens ([a-z0-9-], not starting or ending with a hyphen) joined by single dots, with no trailing dot, port, slash, space or regular expression character (T-1629)."
  }
}

variable "admin_host_rules" {
  description = <<-EOT
    T-1500 (owner answer 8, no VPN): the admin console is served from this ALB, so its host gets two rules of its own beside the global ones.
    `auth_per_5_minutes` is a per-address limit on `^/auth/` paths of that host (sign-in, enrolment, passkey ceremonies), keyed on the address that
    connected to the ALB (`IP`, never `FORWARDED_IP`, which trusts the first X-Forwarded-For entry, the one the client writes). `countries` is an
    optional allow-list of ISO 3166 alpha-2 codes: when non-empty, the admin host is blocked from every other country (also by the connecting
    address); empty (the default) adds no geo rule. null adds neither rule.
  EOT
  type = object({
    host               = string
    auth_per_5_minutes = optional(number, 100)
    countries          = optional(list(string), [])
  })
  default = null

  validation {
    condition     = var.admin_host_rules == null ? true : (var.admin_host_rules.auth_per_5_minutes >= 10 && var.admin_host_rules.auth_per_5_minutes <= 2000)
    error_message = "auth_per_5_minutes must be between 10 (the WAF minimum) and 2000 (the global limit's default)."
  }

  validation {
    condition     = var.admin_host_rules == null ? true : alltrue([for c in var.admin_host_rules.countries : can(regex("^[A-Z]{2}$", c))])
    error_message = "countries are upper-case ISO 3166 alpha-2 codes, such as IL and US."
  }

  validation {
    condition     = var.admin_host_rules == null ? true : can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$", var.admin_host_rules.host))
    error_message = "admin_host_rules.host must be a lower-case DNS name: labels of letters, digits and hyphens ([a-z0-9-], not starting or ending with a hyphen) joined by single dots, with no trailing dot, port, slash, space or regular expression character (T-1629)."
  }
}

variable "rate_limit_per_5_minutes" {
  type    = number
  default = 2000
}

variable "sso_rate_limits" {
  description = <<-EOT
    T-1133: requests per client IP per 5 minutes before the WAF blocks: `start_per_5_minutes` on the SSO starts, `other_per_5_minutes` on
    the callback and the exchange. null turns both rules off: an ALB whose clients share one address (the internal ALB, whose every request
    comes from a console task) must not carry them.
  EOT
  type = object({
    start_per_5_minutes = optional(number, 20)
    other_per_5_minutes = optional(number, 100)
  })
  default  = {}
  nullable = true
  validation {
    condition     = var.sso_rate_limits == null || try(alltrue([for v in [var.sso_rate_limits.start_per_5_minutes, var.sso_rate_limits.other_per_5_minutes] : v >= 10 && v <= 2000]), false)
    error_message = "Each SSO rate limit must be between 10 (the WAF minimum) and 2000 (the global limit's default)."
  }
}

variable "join_rate_limits" {
  description = <<-EOT
    T-2297: requests per client IP per 5 minutes on the public join operations (`/join/*`, with and without `/v1`) before the WAF blocks. One
    person on a phone needs about 50 with every retry (the link's 5 code starts, 5 tries of each code, and 10 each for opening the page again
    and sending the form again). The default, 300, allows for many people behind one address, as at a sign-up event: 50 people with 4 requests
    each, plus half again for retries. The application's own limits (T-2076) apply beside it. null leaves the rule out: an ALB whose clients
    share one address (the internal ALB, whose every request comes from a console task) must not carry it.
  EOT
  type = object({
    per_5_minutes = optional(number, 300)
  })
  default  = {}
  nullable = true
  validation {
    condition     = var.join_rate_limits == null || try(var.join_rate_limits.per_5_minutes >= 10 && var.join_rate_limits.per_5_minutes <= 2000, false)
    error_message = "The join rate limit must be between 10 (the WAF minimum) and 2000 (the global limit's default)."
  }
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
