variable "region" {
  description = "Workload region (T-1308). club-shared stays in us-east-1; the DR copy goes to dr_region."
  type        = string
  default     = "eu-west-1"
}

# T-1307: CloudFront's certificate and WAF web ACL live here. An AWS requirement, not a choice: CloudFront reads ACM certificates and
# CLOUDFRONT-scope web ACLs only in us-east-1, so this does not follow var.region.
variable "edge_region" {
  description = "Region of the aws.edge provider (CloudFront's ACM certificate and WAF web ACL). Must be us-east-1."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.edge_region == "us-east-1"
    error_message = "CloudFront takes certificates and CLOUDFRONT-scope WAF only in us-east-1."
  }
}

variable "dr_region" {
  description = "Region that receives the daily snapshot copy (T-1308: eu-central-1). Must differ from region; terraform_data.dr_region_differs checks it."
  type        = string
  default     = "eu-central-1"
}

variable "account_id" {
  description = "club-staging account id (output member_account_ids.staging of envs/shared)."
  type        = string
}

variable "shared_account_id" {
  type = string
}

variable "assume_role_name" {
  description = "Role assumed in the staging account. The first apply uses OrganizationAccountAccessRole; afterwards the zuz-deploy role this root creates."
  type        = string
  default     = "zuz-deploy"
}

variable "domain" {
  description = "Environment domain; hostnames are api./jit./webhooks./admin./app./console. under it."
  type        = string
  default     = "staging.zuz.example"
}

variable "hosted_zone_id" {
  description = "Route 53 zone in club-shared that contains var.domain."
  type        = string
}

variable "ecr_registry" {
  description = "ECR registry host in club-shared, e.g. 123456789012.dkr.ecr.us-east-1.amazonaws.com."
  type        = string
}

# T-1319: staging's pull-request previews pull zuz-preview/* from club-shared's source registry, which is not replicated (only zuz/* is),
# so this is NOT var.ecr_registry (the eu-west-1 replica). Required: a default would be an account id in a .tf file.
variable "preview_ecr_registry" {
  description = "ECR registry host in club-shared that holds the zuz-preview/* repositories (the `ecr_registry` output of envs/shared, in club-shared's own region), exported to /zuz/staging/preview/ecr_registry for the preview stacks."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com$", var.preview_ecr_registry))
    error_message = "preview_ecr_registry must be a registry host: <12 digits>.dkr.ecr.<region>.amazonaws.com."
  }
}

variable "image_tag" {
  description = "The release tag (sha-<12 hex>) being deployed. It names the release, not the image: IMAGE_TAG (the API reports it), the smoke check and the deploy records use it, and every image is chosen by image_digests (T-0088)."
  type        = string
}

# T-0088: every image runs by digest, read by deploy.yml from the release record /zuz/release/images/<image_tag> (T-0087, written once
# by the release role), never by tag. Keyed by the image's REPOSITORY (zuz/<key>), not the service: the jit service runs the api image,
# so there is never a "jit" key.
variable "image_digests" {
  description = "The release's image digests, keyed by repository: exactly api, worker, admin, console and migrate, each sha256:<64 lowercase hex> (the release record's images, T-0087/T-0088)."
  type        = map(string)

  validation {
    condition     = toset(keys(var.image_digests)) == toset(["api", "worker", "admin", "console", "migrate"])
    error_message = "image_digests must have exactly the keys api, worker, admin, console and migrate (repositories, not services: no jit key)."
  }

  validation {
    condition     = alltrue([for d in values(var.image_digests) : can(regex("^sha256:[0-9a-f]{64}$", d))])
    error_message = "every image_digests value must be sha256: and 64 lowercase hex characters, as the release record holds it."
  }
}

variable "locked_backup_vault_arn" {
  description = "Vault-locked destination in club-shared (output of envs/shared)."
  type        = string
}

variable "webhook_provider_cidrs" {
  description = "Provider egress ranges allowed to reach the webhook listener. Empty disables the listener."
  type        = list(string)
  default     = []
}

variable "admin_allowed_countries" {
  description = "T-1500: ISO 3166 alpha-2 codes (upper case) the admin console's host admits; every other country is blocked at the WAF, by the address that connected. Empty (the default) adds no country rule."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.admin_allowed_countries : can(regex("^[A-Z]{2}$", c))])
    error_message = "admin_allowed_countries are upper-case ISO 3166 alpha-2 codes, such as IL and US."
  }
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.large"
}

variable "create_read_replica" {
  type    = bool
  default = false
}

variable "db_multi_az" {
  description = "RDS Multi-AZ standby for staging's database. Off in staging (owner decision 2026-12-14, T-1540: a cheaper staging; the standby is the instance's second-AZ copy and its cost). envs/prod never reads this: prod keeps the module default, Multi-AZ on."
  type        = bool
  default     = false
}

variable "single_nat_gateway" {
  type    = bool
  default = true
}

variable "deletion_protection" {
  description = "RDS and ALB deletion protection. Stays on in staging too: previews share this database."
  type        = bool
  default     = true
}

variable "markets" {
  description = "Markets this environment builds, lower-case codes. Phase 1 launches only IL (the default); US stays dormant. Add \"us\" to build its api, jit and worker services, hosts, webhook rule and alarms. Must contain \"il\"."
  type        = set(string)
  default     = ["il"]

  validation {
    condition     = contains(tolist(var.markets), "il") && length(setsubtract(var.markets, ["il", "us"])) == 0
    error_message = "markets must contain \"il\" and may only name \"il\" and \"us\"."
  }
}

# T-1214: the Android half of the passkey origins. Each entry is the base64url SHA-256 of a signing certificate (43 characters, no padding)
# and becomes one android:apk-key-hash: origin beside https://<domain>.
variable "auth_android_apk_key_hashes" {
  description = "Signing-certificate hashes (43 base64url characters each) whose Android apps may complete a passkey ceremony; each becomes one android:apk-key-hash: entry in AUTH_ORIGINS. The default [] means Android cannot complete a passkey yet (only the https origin is allowed); iOS is not affected. Entries must be distinct."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for h in var.auth_android_apk_key_hashes : can(regex("^[A-Za-z0-9_-]{43}$", h))]) && length(distinct(var.auth_android_apk_key_hashes)) == length(var.auth_android_apk_key_hashes)
    error_message = "auth_android_apk_key_hashes entries must be 43 base64url characters (A-Z, a-z, 0-9, - and _) and distinct."
  }
}

# T-0089 (orchestrator default 2026-12-08, the same pattern as T-0076's flag in envs/shared); T-0090 sets the default to true in the pull
# request that moves deploy.yml's record writes to zuz-deploy-record. zuz-deploy-guard is in the guarded set: an operator applies it.
variable "staging_deploy_cutover" {
  description = "CUT-OVER (T-0089, T-0090). true (the default since T-0090, which moved deploy.yml's record writes to zuz-deploy-record): zuz-deploy carries zuz-deploy-guard. It is in the guarded set, so an operator applies this root (docs/setup/release.md); false only to back the roll-out out. envs/shared has a variable of the same name."
  type        = bool
  default     = true
}

# T-1902: enrolments a per-diem may be opened for while testing in staging. envs/prod has no such variable, and the process refuses the key there.
variable "perdiem_test_enrolments" {
  description = "Enrolment ids (lower-case uuids, at most 20, distinct) that staging may open a per-diem for; name adult test members only. The default [] passes nothing, and every open is refused."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for id in var.perdiem_test_enrolments : can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", id))]) && length(distinct(var.perdiem_test_enrolments)) == length(var.perdiem_test_enrolments) && length(var.perdiem_test_enrolments) <= 20
    error_message = "perdiem_test_enrolments must be at most 20 distinct lower-case enrolment uuids."
  }
}

# T-2258: the one institution whose US account is an existing account at the bank. envs/prod has no such variable, and the process refuses the key there.
variable "us_banking_sandbox_link" {
  description = "One <institution id>:<account holder id at the bank>: a lower-case uuid, one colon, then 1 to 64 letters, digits, _ or -. The API takes that account as the institution's US account when it links. Not a secret. The default null passes nothing, and every institution links the usual way."
  type        = string
  default     = null

  validation {
    condition     = var.us_banking_sandbox_link == null || can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[A-Za-z0-9_-]{1,64}$", var.us_banking_sandbox_link))
    error_message = "us_banking_sandbox_link must be a lower-case institution uuid, one colon, and an account holder id of 1 to 64 letters, digits, _ or -."
  }
}

# T-2093: the origin the static site (module.web) is served on. One label rule per part, so a scheme other than https, a port, a path, a
# trailing slash, a wildcard and an address are all refused; the API's cross-origin answer needs the origin exactly as a browser sends it.
variable "member_app_url" {
  description = "The https origin staging's static site is served on, lower case, with nothing after the host. The api and worker build the join page's link, the app's invite links and the assistants' consent address on it. Not a secret. The default \"\" passes nothing."
  type        = string
  default     = ""

  validation {
    condition     = var.member_app_url == "" || can(regex("^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.member_app_url))
    error_message = "member_app_url must be one bare https origin: https://, a lower-case host name, and no port, path, trailing slash or wildcard."
  }
}

variable "provider_events" {
  description = "Which adapter sends outbound webhooks: sim, or in-house (this repository's own, which keeps its signing secrets in Secrets Manager) (T-2186)."
  type        = string
  default     = "sim"

  validation {
    condition     = contains(["sim", "in-house"], var.provider_events)
    error_message = "provider_events must be sim or in-house."
  }
}

variable "crowded_binding" {
  description = "The bank binding staging states with provider_funding = crowded (CROWDED_BINDING, api and worker). It is sandbox, and no other value is taken."
  type        = string
  default     = "sandbox"

  validation {
    condition     = var.crowded_binding == "sandbox"
    error_message = "crowded_binding must be sandbox in staging."
  }
}

variable "institution_markets" {
  description = "Markets whose institutions this environment's one worker covers, lower-case codes (INSTITUTION_MARKETS, worker only). The default [] passes nothing and the worker covers its own market. Must contain \"il\", and is refused where var.markets builds both markets."
  type        = set(string)
  default     = []
  nullable    = false

  validation {
    condition     = length(var.institution_markets) == 0 || (contains(tolist(var.institution_markets), "il") && length(setsubtract(var.institution_markets, ["il", "us"])) == 0)
    error_message = "institution_markets must be empty, or contain \"il\" and only name \"il\" and \"us\"."
  }
}
