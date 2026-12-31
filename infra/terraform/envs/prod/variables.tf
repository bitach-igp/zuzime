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
  description = "club-prod account id (output member_account_ids.prod of envs/shared)."
  type        = string
}

variable "shared_account_id" {
  type = string
}

variable "assume_role_name" {
  description = "Role assumed in the prod account. The first apply uses OrganizationAccountAccessRole, which envs/prod-access creates there (prod joined by invitation, so Organizations never made one); afterwards the zuz-deploy role this root creates."
  type        = string
  default     = "zuz-deploy"
}

variable "domain" {
  description = "Environment domain; hostnames are api./jit./webhooks./admin./app./console. under it."
  type        = string
  default     = "zuz.example"
}

variable "hosted_zone_id" {
  description = "Route 53 zone in club-shared that contains var.domain."
  type        = string
}

variable "ecr_registry" {
  description = "ECR registry host in club-shared, e.g. 123456789012.dkr.ecr.us-east-1.amazonaws.com."
  type        = string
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

  validation {
    condition     = can(regex("^arn:[a-z-]+:backup:[a-z0-9-]+:[0-9]{12}:backup-vault:.+$", var.locked_backup_vault_arn))
    error_message = "locked_backup_vault_arn must be a backup vault ARN (arn:<partition>:backup:<region>:<12-digit account>:backup-vault:<name>), the output of envs/shared; T-1343 reads the copy destination's region from it."
  }
}

variable "kms_cross_account_narrow" {
  description = "T-1343: narrow kms_rds's cross-account statement (CreateGrant only for AWS resources, the decrypt family only through backup and rds endpoints). Turn on only after a copy into zuz-locked has completed and envs/shared's kms_backup_cross_account_narrow copy passed (README, DR). Rollback: set false and apply, which restores T-1331's broad statement."
  type        = bool
  default     = false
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
  default = "db.r7g.large"
}

variable "create_read_replica" {
  type    = bool
  default = true
}

variable "single_nat_gateway" {
  type    = bool
  default = false
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "break_glass_principal_arns" {
  description = "ARN patterns of the Identity Center permission-set roles in club-shared allowed to assume the break-glass role: arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_<set>_???????????????? (the leading * covers the optional region segment; the 16 ? match the per-provisioning id, so a re-provisioned permission set keeps working; the id is never a *, which would also match another set named <set>_X). Matched by ArnLike on aws:PrincipalArn, with a break-glass-* session name. MFA is enforced by Identity Center itself (its settings must require it): federated sessions carry no aws:MultiFactorAuthPresent."
  type        = list(string)
  default     = []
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

# T-1318: the SES identity prod shares with legacy systems. It exists already and is never created, imported or managed by this root.
variable "shared_ses_identity_arn" {
  description = "ARN of the existing SES identity ZuZ sends from in prod (arn:<partition>:ses:<ses_region>:<account>:identity/<domain>), shared with legacy systems. Set, module.ses creates no identity, DKIM or MAIL FROM resource and the task roles get SendEmail on this ARN and ZuZ's configuration set only; it is never imported. Who rotates its keys and records is the identity's owner, not Terraform (docs/setup/notify-aws.md). Null: module.ses creates var.domain's own identity (staging's way; do not use that in prod while this one exists)."
  type        = string
  default     = null

  validation {
    condition     = var.shared_ses_identity_arn == null || can(regex("^arn:[a-z-]+:ses:[a-z0-9-]+:[0-9]{12}:identity/[^*?]+$", coalesce(var.shared_ses_identity_arn, "")))
    error_message = "shared_ses_identity_arn must be a full SES identity ARN (arn:<partition>:ses:<region>:<account>:identity/<name>), no wildcard."
  }
}

# T-1316: account-wide controls wait for the legacy audit.
variable "manage_account_public_access_block" {
  description = "false (default): envs/prod does not manage the account-wide S3 public-access block, because prod is shared with legacy systems and the block would cut every public legacy bucket at once. true: it sets all four settings. Flip it only after the legacy audit (tools/release/prod/legacy-account-audit.sh, docs/setup/prod-legacy.md) shows no legacy bucket with a public policy, ACL or access point, and only as an operator apply through OrganizationAccountAccessRole (T-1306's SCP allows no other principal to change the block)."
  type        = bool
  default     = false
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

# T-2187: required, so a plan asks for it. The rule is staging's (T-2093): one bare https origin, exactly as a browser sends it.
variable "member_app_url" {
  description = "The https origin the member app's web site is served on, lower case, with nothing after the host. The api and worker build the join page's link, the app's invite links and the assistants' consent address on it. Not a secret."
  type        = string

  validation {
    condition     = can(regex("^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.member_app_url))
    error_message = "member_app_url must be one bare https origin: https://, a lower-case host name, and no port, path, trailing slash or wildcard."
  }
}

variable "crowded_binding" {
  description = "The bank binding prod states with provider_funding = crowded: sandbox or live (CROWDED_BINDING, api and worker). It changes the recorded mode only: the base address and the token are secrets. No default: provider_funding = crowded refuses to plan without it, and without crowded it is not passed."
  type        = string
  default     = null

  validation {
    condition     = var.crowded_binding == null ? true : contains(["sandbox", "live"], var.crowded_binding)
    error_message = "crowded_binding must be sandbox or live."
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
