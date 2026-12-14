variable "github_repository" {
  description = "owner/repo that may assume the CI roles. Feeds only the job_workflow_ref path of every subject (<owner>/<repo>/.github/workflows/<file>@<ref>), which keeps the plain names; the `repo` claim is github_repository_subject."
  type        = string
}

variable "github_repository_subject" {
  description = <<-EOT
    The exact value of the `repo` claim in GitHub's OIDC subject, `<owner>@<owner id>/<repo>@<repository id>` (T-1531). GitHub forces
    immutable subject claims on this repository (created or renamed after 2026-07-15), so the claim carries the numeric ids, while
    job_workflow_ref keeps the plain `<owner>/<repo>` path (github_repository). No default: one derived from github_repository would
    silently render the plain-name shape, which no job presents any more. An exact value, never a wildcard: no `*`, no `?`, no `:`, no
    space. Its names must be github_repository's. The ids are in the probe's `sub` (docs/setup/release.md, "Immutable claims").
  EOT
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

variable "role_name" {
  description = "The non-prod CI role: the workflows in ci_workflow_subjects on main, staging and pull requests. It can never reach a prod role."
  type        = string
  default     = "zuz-github-ci"
}

variable "prod_role_name" {
  description = "The prod CI role: no longer a GitHub role. It trusts no GitHub OIDC subject; after prod_pipeline_cutover only prod_pipeline_deploy_role_arn (sts:AssumeRole), before it nobody (T-0074, T-0078). Kept under its old name so the deploy roles that trust it by ARN need no change."
  type        = string
  default     = "zuz-github-ci-prod"
}

variable "ci_workflow_subjects" {
  description = <<-EOT
    Who may assume the non-prod role (T-0074): each entry names a workflow file in .github/workflows and the context it runs in,
    `ref:refs/heads/main` (a job without an environment, on main), `environment:<name>` (a job on that GitHub environment, run from main)
    or `pull_request` (a pull request job without an environment). The module renders each in the customised subject shape, verified
    against real tokens on 2026-12-13 (docs/setup/release.md; the `repo` field is github_repository_subject, T-1531). A preview.yml
    `pull_request` entry also gets preview.yml's one exact subject for a merged-then-closed pull request (ref refs/heads/main), used by
    its teardown alone. Never prod, never deploy.yml on environment:staging (that job has its own
    role, zuz-github-staging-deploy, T-0076) and never release.yml (it has its own role, zuz-github-release, the only one that may push
    a release image, T-0086).
  EOT
  type = list(object({
    workflow = string
    context  = string
  }))
  default = [
    { workflow = "deploy.yml", context = "ref:refs/heads/main" }, # the verify job (no environment)
    { workflow = "deploy-web.yml", context = "environment:staging" },
    { workflow = "preview.yml", context = "pull_request" },
  ]

  validation {
    condition = length(var.ci_workflow_subjects) > 0 && alltrue([
      for s in var.ci_workflow_subjects :
      can(regex("^[A-Za-z0-9_-][A-Za-z0-9._-]*\\.ya?ml$", s.workflow)) &&
      can(regex("^(ref:refs/heads/main|pull_request|environment:[A-Za-z0-9_-]+)$", s.context)) &&
      !can(regex("(?i)prod", "${s.workflow} ${s.context}"))
    ])
    error_message = "ci_workflow_subjects: each workflow is one file name in .github/workflows (no path, no wildcard), each context is ref:refs/heads/main, pull_request or environment:<name>, and none names prod: prod is never reached through the non-prod role (T-0070, T-0074)."
  }

  validation {
    condition     = !anytrue([for s in var.ci_workflow_subjects : s.workflow == "deploy.yml" && s.context == "environment:staging"])
    error_message = "ci_workflow_subjects must not list deploy.yml on environment:staging: the staging deploy runs as zuz-github-staging-deploy, the only role that reaches staging's deploy record (T-0076)."
  }

  validation {
    condition     = !anytrue([for s in var.ci_workflow_subjects : can(regex("^release\\.ya?ml$", s.workflow))])
    error_message = "ci_workflow_subjects must not list release.yml, in any context: the release runs as zuz-github-release, the only role that may push a release image (T-0086)."
  }

  validation {
    condition     = !anytrue([for s in var.ci_workflow_subjects : can(regex("^preview-app\\.ya?ml$", s.workflow))])
    error_message = "ci_workflow_subjects must not list preview-app.yml, in any context: the standing preview deploys as zuz-github-preview-app, which has its own state object (T-1482)."
  }
}

variable "preview_app_role_name" {
  description = "The standing preview's role (T-1482): assumable only by preview-app.yml on main (subjects in preview_app_subjects, fixed shape in the module). Must differ from every other CI role and start with zuz- (envs/shared's repository Deny names zuz-*)."
  type        = string
  default     = "zuz-github-preview-app"
}

variable "preview_app_subjects" {
  description = <<-EOT
    Who may assume the standing preview's role (T-1482): each entry names preview-app.yml and the context it runs in, `ref:refs/heads/main`
    (a job without an environment, on main). The module renders each in the customised subject shape, which is INFERRED for push and
    workflow_dispatch jobs: docs/setup/release.md verifies it against real tokens of both before any apply. Never a pull request, never an environment, never another workflow:
    the subject is not added to ci_workflow_subjects.
  EOT
  type = list(object({
    workflow = string
    context  = string
  }))
  default = [
    { workflow = "preview-app.yml", context = "ref:refs/heads/main" },
  ]

  validation {
    condition = length(var.preview_app_subjects) > 0 && alltrue([
      for s in var.preview_app_subjects :
      s.workflow == "preview-app.yml" && s.context == "ref:refs/heads/main"
    ])
    error_message = "preview_app_subjects: at least one entry, each exactly preview-app.yml (one file name, no path, no wildcard) in the context ref:refs/heads/main: a pull request, an environment or another workflow never gets the standing preview's role (T-1482)."
  }
}

variable "thumbprints" {
  description = "GitHub OIDC root CA thumbprints. AWS no longer validates these for GitHub, but the API still requires at least one value."
  type        = list(string)
  default     = ["6938fd4d98bab03faadb97b34396831e3780aea1", "1c58a3a8518e8759bf075b76b750d4f2df264fcd"]
}

# ---- ECR (T-0086) -----------------------------------------------------------------------------------------------------
# Two sets of repositories (modules/ecr-repositories, T-0075): the release repositories (zuz/<app>), which only the release role may
# push to, and the pull-request preview repositories (zuz-preview/<app>), which only the non-prod role may push to. Each is a list of
# exact repository ARNs: no wildcard, and no ARN in both lists.

variable "release_repository_arns" {
  description = "The release repositories (zuz/<app>): the release role pushes to them; the non-prod role only reads them (deploy.yml's verify job)."
  type        = list(string)

  validation {
    condition     = length(var.release_repository_arns) > 0 && alltrue([for a in var.release_repository_arns : can(regex("^arn:[a-z-]+:ecr:[a-z0-9-]+:[0-9]{12}:repository/[a-z0-9][a-z0-9._/-]*$", a))])
    error_message = "release_repository_arns: at least one, each an exact ECR repository ARN (no wildcard)."
  }
}

variable "release_replica_repository_arns" {
  description = "T-1309: the replica of the release repositories (T-1319, the replica region). The non-prod role may only describe images in them (deploy.yml's replica wait); nobody here pushes to them."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.release_replica_repository_arns : can(regex("^arn:[a-z-]+:ecr:[a-z0-9-]+:[0-9]{12}:repository/[a-z0-9][a-z0-9._/-]*$", a))])
    error_message = "release_replica_repository_arns: each an exact ECR repository ARN (no wildcard)."
  }

  validation {
    condition     = length(setintersection(toset(var.release_replica_repository_arns), toset(var.preview_repository_arns))) == 0
    error_message = "A preview repository may not be listed as a release replica."
  }
}

variable "preview_repository_arns" {
  description = "The pull-request preview repositories (zuz-preview/<app>): the only repositories the non-prod role may push to. None of them may be a release repository."
  type        = list(string)

  validation {
    condition     = length(var.preview_repository_arns) > 0 && alltrue([for a in var.preview_repository_arns : can(regex("^arn:[a-z-]+:ecr:[a-z0-9-]+:[0-9]{12}:repository/[a-z0-9][a-z0-9._/-]*$", a))])
    error_message = "preview_repository_arns: at least one, each an exact ECR repository ARN (no wildcard)."
  }

  validation {
    condition     = length(setintersection(toset(var.preview_repository_arns), toset(var.release_repository_arns))) == 0
    error_message = "A repository may not be both a release and a preview repository: the non-prod role (any pull request) would push to it (T-0086)."
  }
}

variable "standing_repository_arns" {
  description = "T-1534: the standing preview's repositories (zuz-preview-standing/<app>): the only repositories the preview-app role (zuz-github-preview-app) may push to or read. None may be a release or a pull-request preview repository, so the non-prod role (any pull request) never pushes where the standing deploy trusts what it finds."
  type        = list(string)

  validation {
    condition     = length(var.standing_repository_arns) > 0 && alltrue([for a in var.standing_repository_arns : can(regex("^arn:[a-z-]+:ecr:[a-z0-9-]+:[0-9]{12}:repository/[a-z0-9][a-z0-9._/-]*$", a))])
    error_message = "standing_repository_arns: at least one, each an exact ECR repository ARN (no wildcard)."
  }

  validation {
    condition     = length(setintersection(toset(var.standing_repository_arns), toset(concat(var.preview_repository_arns, var.release_repository_arns)))) == 0
    error_message = "A repository may not be both a standing repository and a preview or release repository: zuz-github-ci (any pull request) pushes the preview repositories and would plant a standing-<sha> image (T-1534)."
  }
}

variable "assumable_role_arns" {
  description = "Deploy role ARNs the NON-PROD CI role may assume: club-staging's zuz-deploy only. Refused if it lists prod's deploy role or staging's zuz-deploy-record."
  type        = list(string)

  validation {
    condition     = !contains(var.assumable_role_arns, var.prod_deploy_role_arn)
    error_message = "assumable_role_arns must not list prod's deploy role: the non-prod role (main, pull requests, staging) never reaches prod (T-0070)."
  }

  validation {
    condition     = !contains(var.assumable_role_arns, var.staging_record_role_arn) && !anytrue([for a in var.assumable_role_arns : endswith(a, ":role/zuz-deploy-record")])
    error_message = "assumable_role_arns must not list staging's zuz-deploy-record: a pull-request job never reaches the staging deploy record (T-0076)."
  }
}

variable "prod_deploy_role_arn" {
  description = "Prod's deploy role ARN: only the prod CI role may assume it (it also gets assumable_role_arns, staging's, for the prod gate)."
  type        = string
}

variable "staging_domain" {
  description = "Staging's domain in the shared hosted zone (a subdomain, e.g. staging.example.com). The non-prod role may change records only at this name and under it."
  type        = string

  validation {
    condition     = length(split(".", var.staging_domain)) >= 3 && !can(regex("[*?]", var.staging_domain)) && !can(regex("(?i)prod", var.staging_domain))
    error_message = "staging_domain must be a subdomain of the zone (at least three labels, so never the zone apex), with no wildcard and no prod name (T-0070)."
  }
}

variable "state_object_keys" {
  description = "Terraform state object keys the non-prod role may read and write (the per-PR previews: preview/pr-<n>.tfstate). Never prod's, never staging's, never the standing preview's preview/app.tfstate (T-1482)."
  type        = list(string)
  default     = ["preview/pr-*"]

  validation {
    condition     = !anytrue([for k in var.state_object_keys : can(regex("(?i)prod", k))])
    error_message = "state_object_keys must not name prod's state: the prod role owns it (T-0070)."
  }

  # Each key is used as `<key>` (the object resource) and as `<key>*` (the lock table's LeadingKeys and the bucket's s3:prefix), with
  # IAM's `*` any run and `?` one character: refused if the `<key>*` form reaches staging's state object or its -md5 digest item, so
  # envs/staging.tfstat, envs/staging and envs/ are refused as well as the key itself.
  validation {
    condition = !anytrue(flatten([
      for k in var.state_object_keys : [
        for t in ["envs/staging.tfstate", "envs/staging.tfstate-md5"] :
        can(regex("^${replace(replace(replace(k, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}.*$", t))
      ]
    ]))
    error_message = "state_object_keys must not reach envs/staging.tfstate: only the staging deploy (zuz-github-staging-deploy) writes the state the staging apply runs from (T-0076)."
  }

  # T-1482: the standing preview's state belongs to zuz-github-preview-app alone; same `<key>*` test as above, so preview/*, preview/a*
  # and preview/app.tfstate are refused as well as preview/app.tfstate*.
  validation {
    condition = !anytrue(flatten([
      for k in var.state_object_keys : [
        for t in ["preview/app.tfstate", "preview/app.tfstate-md5"] :
        can(regex("^${replace(replace(replace(k, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}.*$", t))
      ]
    ]))
    error_message = "state_object_keys must not reach preview/app.tfstate: only the standing preview's role (zuz-github-preview-app) writes the state the standing preview runs from (T-1482)."
  }
}

variable "prod_state_object_keys" {
  description = "Terraform state object keys the prod role may read and write: prod's root alone."
  type        = list(string)
  default     = ["envs/prod.tfstate"]

  # Never envs/prod-pipeline.tfstate (T-0081): the deploy build works through this role, and must not rewrite the pipeline that
  # approves it. Each key is also used as `<key>*`, so only the one exact key is accepted.
  validation {
    condition     = var.prod_state_object_keys == tolist(["envs/prod.tfstate"])
    error_message = "prod_state_object_keys is exactly [\"envs/prod.tfstate\"]: the prod role reaches prod's state and nothing else, never the pipeline's own (T-0078)."
  }
}

variable "hosted_zone_arns" {
  description = "Route 53 hosted zone ARNs both CI roles may write records in (ACM validation, preview hostnames)."
  type        = list(string)
  default     = []
}

variable "state_bucket_arn" {
  type = string
}

variable "state_lock_table_arn" {
  type = string
}

variable "state_kms_key_arn" {
  type = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------

variable "plan_role_name" {
  description = "The read-only plan role: assumable only by terraform-plan.yml on a pull request (subject fixed in the module, T-0074); reads staging's state and assumes staging's zuz-plan. Must differ from both CI roles."
  type        = string
  default     = "zuz-github-plan"
}

variable "plan_assumable_role_arn" {
  description = "Staging's zuz-plan role ARN (composed by envs/shared from the staging account id): the only role the plan role may assume."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-plan$", var.plan_assumable_role_arn)) && split(":", var.plan_assumable_role_arn)[4] != split(":", var.prod_deploy_role_arn)[4]
    error_message = "plan_assumable_role_arn must be a zuz-plan role outside prod's account: a pull request plans staging only (T-0094)."
  }
}

variable "plan_state_object_key" {
  description = "The one Terraform state object the plan role may read: staging's."
  type        = string
  default     = "envs/staging.tfstate"

  validation {
    condition     = !can(regex("(?i)prod", var.plan_state_object_key)) && !can(regex("[*?]", var.plan_state_object_key))
    error_message = "plan_state_object_key must be one exact key and never prod's state (T-0094)."
  }
}

# ---- the staging-deploy role (T-0076) --------------------------------------------------------------------------------

variable "staging_deploy_role_name" {
  description = "The staging-deploy role: assumable only by deploy.yml on environment:staging from main (subject fixed in the module, T-0076). Must differ from every other CI role."
  type        = string
  default     = "zuz-github-staging-deploy"
}

variable "staging_record_role_arn" {
  description = "Staging's zuz-deploy-record role ARN (composed by envs/shared from the staging account id; created by T-0089): only the staging-deploy role may assume it."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-deploy-record$", var.staging_record_role_arn)) && split(":", var.staging_record_role_arn)[4] != split(":", var.prod_deploy_role_arn)[4]
    error_message = "staging_record_role_arn must be a zuz-deploy-record role outside prod's account (T-0076)."
  }
}

variable "staging_deploy_assumable_role_arns" {
  description = "Role ARNs the staging-deploy role may assume: staging's zuz-deploy and zuz-deploy-record. Must list staging_record_role_arn; nothing in prod's account."
  type        = list(string)

  validation {
    condition = contains(var.staging_deploy_assumable_role_arns, var.staging_record_role_arn) && !contains(var.staging_deploy_assumable_role_arns, var.prod_deploy_role_arn) && alltrue([
      for a in var.staging_deploy_assumable_role_arns :
      can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-deploy(-record)?$", a)) && split(":", a)[4] != split(":", var.prod_deploy_role_arn)[4] &&
      split(":", a)[4] == split(":", var.staging_record_role_arn)[4]
    ])
    error_message = "staging_deploy_assumable_role_arns lists staging's zuz-deploy and zuz-deploy-record only (staging_record_role_arn included), all in staging_record_role_arn's account, never a role in prod's account (T-0076)."
  }
}

variable "staging_deploy_state_object_keys" {
  description = "Terraform state object keys the staging-deploy role may read and write: staging's root alone."
  type        = list(string)
  default     = ["envs/staging.tfstate"]

  validation {
    condition     = var.staging_deploy_state_object_keys == tolist(["envs/staging.tfstate"])
    error_message = "staging_deploy_state_object_keys is exactly [\"envs/staging.tfstate\"]: the staging-deploy role reaches staging's state and nothing else (T-0076)."
  }
}

variable "staging_deploy_cutover" {
  description = <<-EOT
    Transitional (T-0076, flipped to true by T-0090). false: the non-prod role keeps its pre-T-0076 trust of deploy.yml on
    environment:staging and its read-write access to envs/staging.tfstate, so applying envs/shared before deploy.yml runs as
    zuz-github-staging-deploy breaks no staging deploy. true: the strict shape, in which only zuz-github-staging-deploy is trusted
    with that subject and only it reaches staging's state. The staging-deploy role exists in both.
  EOT
  type        = bool
  default     = false
  nullable    = false
}

# ---- the release role (T-0086) ---------------------------------------------------------------------------------------

variable "release_role_name" {
  description = "The release role: assumable only by release.yml on main (subject fixed in the module, T-0086); the only role that may push to the release repositories. Must differ from every other CI role and start with zuz- (envs/shared's repository Deny names zuz-*)."
  type        = string
  default     = "zuz-github-release"
}

# ---- the release record (T-0087) -------------------------------------------------------------------------------------

variable "release_record_parameter_arn" {
  description = "The release record parameters, one per release tag: arn:<partition>:ssm:<region>:<club-shared>:parameter/zuz/release/images/* (composed by envs/shared). Only the release role may write them (create, never overwrite); the non-prod and prod roles may read them."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:ssm:[a-z0-9-]+:[0-9]{12}:parameter/zuz/release/images/\\*$", var.release_record_parameter_arn))
    error_message = "release_record_parameter_arn must be arn:<partition>:ssm:<region>:<12-digit account>:parameter/zuz/release/images/* exactly (T-0087)."
  }
}

# ---- the prod pipeline (T-0078) --------------------------------------------------------------------------------------
# Both roles are T-0084's, in prod's account, named zuz-prod-pipeline-* (the prefix T-0085's guard protects). envs/shared composes them
# from prod's account id; the module refuses either in the shared account (a precondition on the prod role) or outside prod's account.

variable "handoff_role_name" {
  description = "The handoff role: assumable only by release.yml on main (subject fixed in the module); may only assume prod_pipeline_starter_role_arn. Must differ from every other role name and start with zuz-."
  type        = string
  default     = "zuz-github-prod-handoff"
}

variable "prod_pipeline_cutover" {
  description = <<-EOT
    Transitional (T-0078). false: the prod CI role keeps T-0074's closed trust (nobody may assume it); the handoff role exists, so
    envs/prod-pipeline's starter role, which trusts it by ARN, can be created. true: the prod CI role trusts the prod pipeline's deploy
    build role alone. IAM refuses a trust naming a role that does not exist, so set true only once envs/prod-pipeline (with T-1302's
    deploy body) is applied; false is the back-out.
  EOT
  type        = bool
  default     = false
  nullable    = false
}

variable "prod_pipeline_deploy_role_arn" {
  description = "The prod pipeline's deploy build role (T-0084, default zuz-prod-pipeline-deploy): the only principal the prod CI role trusts."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-prod-pipeline-[A-Za-z0-9-]+$", var.prod_pipeline_deploy_role_arn)) && split(":", var.prod_pipeline_deploy_role_arn)[4] == split(":", var.prod_deploy_role_arn)[4]
    error_message = "prod_pipeline_deploy_role_arn must be one exact zuz-prod-pipeline-* role ARN (no wildcard) in prod's account, the account of prod_deploy_role_arn (T-0078)."
  }
}

variable "prod_pipeline_starter_role_arn" {
  description = "The prod pipeline's starter role (T-0084, default zuz-prod-pipeline-start): the only role the handoff role may assume."
  type        = string

  validation {
    condition = (
      can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-prod-pipeline-[A-Za-z0-9-]+$", var.prod_pipeline_starter_role_arn)) &&
      split(":", var.prod_pipeline_starter_role_arn)[4] == split(":", var.prod_deploy_role_arn)[4] &&
      var.prod_pipeline_starter_role_arn != var.prod_pipeline_deploy_role_arn
    )
    error_message = "prod_pipeline_starter_role_arn must be one exact zuz-prod-pipeline-* role ARN in prod's account, and not the deploy build role (T-0078)."
  }
}
