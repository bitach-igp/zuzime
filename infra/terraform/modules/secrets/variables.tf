variable "prefix" {
  description = "Secret name prefix, e.g. zuz/staging."
  type        = string
}

variable "names" {
  description = "Logical secret names created under the prefix."
  type        = list(string)
}

variable "kms_key_arn" {
  description = "CMK that encrypts the secrets."
  type        = string
}

variable "region" {
  description = "Region used in the kms:ViaService condition of the read policy."
  type        = string
  default     = "us-east-1"
}

variable "recovery_window_in_days" {
  type    = number
  default = 30
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "events_secret_arn" {
  description = "ARN pattern of the webhook signing secrets the in-house events adapter keeps (arn:...:secret:<prefix>/*); null grants nothing (T-2186)."
  type        = string
  default     = null

  validation {
    condition     = var.events_secret_arn == null || can(regex("^arn:[a-z-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9_+=.@/-]+/[*]$", var.events_secret_arn))
    error_message = "events_secret_arn must be null or one Secrets Manager prefix in one region and account, ending in /*."
  }
}
