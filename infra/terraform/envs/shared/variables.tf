variable "region" {
  type    = string
  default = "us-east-1"
}

variable "shared_account_id" {
  description = "club-shared, which is also the Organization management account."
  type        = string
}

variable "member_accounts" {
  description = "Member accounts to create under the Organization, keyed by environment name: staging alone. Prod is never created here (T-1305): see prod_account_id."
  type = map(object({
    name  = string
    email = string
  }))
  default = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.example" }
  }

  validation {
    condition     = !contains(keys(var.member_accounts), "prod")
    error_message = "prod is the existing account: pass prod_account_id (T-1305), do not create it through member_accounts."
  }

  # AWS sends each new account's root sign-in to this address. The defaults are placeholders on a reserved domain nobody owns.
  validation {
    condition     = alltrue([for a in values(var.member_accounts) : !endswith(lower(a.email), ".example")])
    error_message = "member_accounts must use real root e-mail addresses you control, not the .example placeholders (T-0057)."
  }
}

variable "prod_account_id" {
  description = "The existing prod account (it also runs legacy systems), which joins the Organization by invitation (T-1305). No default and never typed into a .tf file: pass it with -var or a tfvars file kept outside the repository."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.prod_account_id))
    error_message = "prod_account_id must be a 12-digit AWS account id."
  }
}

variable "prod_account_joined" {
  description = "false until prod has accepted the Organization's invitation. true imports the existing account into aws_organizations_account.prod (needs prod_account_email); the import must plan no change to it."
  type        = bool
  default     = false
  nullable    = false
}

variable "prod_account_email" {
  description = "The existing prod account's REAL root e-mail, required once prod_account_joined is true. Ignored after the import, but it is the backstop: if a plan ever tried to create prod instead of importing it, AWS CreateAccount refuses an e-mail another account already has (EMAIL_ALREADY_EXISTS), so no second prod account can be made. Never a new or placeholder address."
  type        = string
  default     = null

  validation {
    condition     = !var.prod_account_joined || try(trimspace(var.prod_account_email) != "" && !endswith(lower(var.prod_account_email), ".example"), false)
    error_message = "prod_account_joined needs prod_account_email, the existing prod account's real root e-mail (not empty, not a .example placeholder)."
  }
}

variable "root_domain" {
  description = "Public hosted zone managed in club-shared. Pass the real domain: the .example placeholder is refused."
  type        = string
  default     = "zuz.example"

  validation {
    condition     = !endswith(lower(var.root_domain), ".example")
    error_message = "root_domain must be the real domain you own (T-0057); .example is a reserved placeholder."
  }
}

variable "dmarc_report_address" {
  description = "Mailbox that receives DMARC aggregate reports. No default: someone must own it."
  type        = string
}

variable "dmarc_policy" {
  description = "none at first; quarantine after two clean weeks of reports (docs/setup/domain.md)."
  type        = string
  default     = "none"
}

variable "postmark_dkim" {
  description = "Postmark DKIM selector and public-key TXT value, from the sender signature page. Null until the sender exists there."
  type = object({
    selector = string
    value    = string
  })
  default = null
}

variable "spf_includes" {
  description = "Hostnames the apex SPF record includes (T-1381). The default is Postmark only; a domain whose staff mail is on Google Workspace passes [\"_spf.google.com\", \"spf.mtasv.net\"]."
  type        = list(string)
  default     = ["spf.mtasv.net"]
}

variable "mx_records" {
  description = "Apex MX records (T-1381) of a domain moved in with its mail elsewhere, e.g. [{ priority = 1, host = \"smtp.google.com.\" }]. Empty writes none. Real values come from the owner's tfvars, never the repo."
  type = list(object({
    priority = number
    host     = string
  }))
  default = []
}

variable "apex_txt_verifications" {
  description = "Extra apex TXT values (T-1381), e.g. google-site-verification=<token>; published in the same record set as the SPF string. Empty writes none."
  type        = list(string)
  default     = []
}

variable "extra_dkim" {
  description = "DKIM keys of other senders (T-1381), selector => TXT value, e.g. { google = \"v=DKIM1;k=rsa;p=...\" }. Empty writes none."
  type        = map(string)
  default     = {}
}

variable "caa_report_address" {
  description = "Optional mailbox for certificate-issuance violations."
  type        = string
  default     = null
}

variable "github_repository" {
  description = "owner/repo allowed to assume the CI role."
  type        = string
}

variable "github_repository_subject" {
  description = "The exact `repo` claim of GitHub's OIDC subject, <owner>@<owner id>/<repo>@<repository id> (T-1531): GitHub forces immutable claims on this repository, so every role trusts the ids. The owner sets it in the uncommitted tfvars file beside github_repository, as github_repository_subject = \"<owner>@<owner id>/<repo>@<repository id>\" (the real value and where its ids come from: docs/setup/release.md, \"Immutable claims\"). No default."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9-]+@[0-9]+/[A-Za-z0-9._-]+@[0-9]+$", var.github_repository_subject))
    error_message = "github_repository_subject must be <owner>@<owner id>/<repo>@<repository id> (for example acme@7/club@9): an exact value with both numeric ids, no wildcard, no ':' and no space."
  }

  validation {
    condition     = replace(var.github_repository_subject, "/@[0-9]+/", "") == var.github_repository
    error_message = "github_repository_subject must name the same owner and repository as github_repository (the names without the ids)."
  }
}

variable "ecr_repositories" {
  description = "Apps with a release repository, zuz/<app>: release.yml pushes them (as zuz-github-release, T-0086), staging and prod run them. postgres-tool (T-1546) is not an app: it holds the pinned copy of the official Postgres image that staging's preview db-tool task runs (release.yml's tool-images job copies it by digest from envs/staging/tool-images.json); it takes part in the release set's push Deny, pull Allow, replication and Inspector scope, and has no release record entry."
  type        = list(string)
  default     = ["api", "worker", "admin", "console", "migrate", "postgres-tool"]
}

variable "preview_ecr_repositories" {
  description = "Apps with a pull-request preview repository, zuz-preview/<app>: the three images preview.yml builds (as zuz-github-ci, T-0086)."
  type        = list(string)
  default     = ["api", "worker", "admin"]
}

variable "state_bucket_name" {
  type    = string
  default = "zuzime-tfstate"
}

variable "lock_table_name" {
  type    = string
  default = "zuzime-tfstate-lock"
}

variable "allowed_regions" {
  description = "Regions the SCP zuz-guardrails permits for regional services: the two European workload regions, and club-shared's region (var.region, which must be listed), also home to CloudFront's certificate and WAF and to prod's legacy systems."
  type        = list(string)
  default     = ["eu-west-1", "eu-central-1", "us-east-1"]
}

variable "locked_vault_region" {
  description = "Region of the locked backup vault zuz-locked and its key (T-1317, owner decision 2026-12-08). Must be in allowed_regions."
  type        = string
  default     = "eu-central-1"
}

variable "kms_backup_cross_account_narrow" {
  description = "T-1343: narrow module.kms_backup's cross-account statement (CreateGrant only for AWS resources, the decrypt family only through backup and rds endpoints in locked_vault_region). First step of the rollout (README, DR): turn on only after a copy into zuz-locked has completed with the broad statement, then run an on-demand copy job. Rollback: set false and apply, which restores T-1331's broad statement."
  type        = bool
  default     = false
}

variable "ecr_replica_region" {
  description = "Region the release repositories (zuz/*) replicate to, and staging and prod pull them from (T-1319, owner decision 2026-12-08). Must be in allowed_regions and not club-shared's own region."
  type        = string
  default     = "eu-west-1"
}

variable "attach_region_scp_to_prod" {
  description = "false (default): zuz-guardrails binds staging alone. true attaches it to prod too (needs prod_account_joined), and only after T-1316's audit of prod's legacy systems and a before-and-after prod plan show it breaks nothing. Once true, re-apply envs/prod-access only as OrganizationAccountAccessRole itself (docs/setup/release.md)."
  type        = bool
  default     = false
  nullable    = false
}

variable "attach_rcp_to_prod" {
  description = "false (default): zuz-prod-external-trust (T-1301) is created and attached to nothing. true attaches it to prod (needs prod_account_joined), only after T-1316's audit and a before-and-after plan of envs/prod and envs/shared; independent of attach_region_scp_to_prod. Back out by setting false and applying (docs/setup/prod-legacy.md, Part 4)."
  type        = bool
  default     = false
  nullable    = false
}

variable "staging_deploy_cutover" {
  description = "CUT-OVER (T-0076, T-0089, T-0090). true (the default since T-0090, which moved deploy.yml's staging job to zuz-github-staging-deploy and its record writes to zuz-deploy-record): zuz-github-ci loses deploy.yml on environment:staging and staging's state (module.oidc), and the SCP zuz-guardrails carries ProtectStagingDeployRecord. false only to back the roll-out out (docs/setup/release.md); envs/staging has a variable of the same name."
  type        = bool
  default     = true
}

variable "interim_site_enabled" {
  description = "T-1383: serve a static \"Coming soon\" page at the apex and www of root_domain (private S3 bucket, CloudFront with Origin Access Control, ACM certificate in us-east-1, alias A and AAAA records). Off by default, so the live plan is unchanged until the owner turns it on. MUST be set back to false (and applied) before the first envs/prod apply that creates web_apex: prod's web distribution takes the same apex alias and CloudFront refuses an alias another distribution holds (docs/setup/domain.md, \"Interim Coming Soon page\"). Needs region = us-east-1, the only region CloudFront takes certificates from."
  type        = bool
  default     = false
  nullable    = false
}

variable "pager_endpoint" {
  description = "HTTPS endpoint of the pager integration for zuz-shared-pages (T-1380): the same value as prod's pager_endpoint. No default and never written in the repository: pass it with -var or a tfvars file kept outside it."
  type        = string
  sensitive   = true

  validation {
    condition     = startswith(var.pager_endpoint, "https://")
    error_message = "The pager endpoint must be an https:// URL."
  }
}
