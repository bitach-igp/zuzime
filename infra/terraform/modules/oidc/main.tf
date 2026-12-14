# GitHub Actions OIDC trust: one identity provider, FIVE GitHub roles (T-0070, T-0094, T-0076, T-0086, T-0078) and the prod CI role,
# which is not a GitHub role any more (T-0078). No long-lived access keys exist anywhere in the platform. Every role name starts with
# zuz-, so envs/shared's repository Deny on role/zuz-* (T-0075) covers it.
#
#   zuz-github-ci       (var.role_name)       subjects: var.ci_workflow_subjects, each naming its workflow file and branch (T-0074):
#                          deploy.yml (verify) on main, deploy-web.yml on environment:staging from main, preview.yml on pull requests.
#                          Never release.yml (T-0086: it has its own role). Pushes images ONLY to the preview repositories
#                          (var.preview_repository_arns, zuz-preview/*) and only reads the release repositories (deploy.yml's verify
#                          job), manages records in the listed hosted zones, reads/writes the previews' Terraform state (not staging's,
#                          T-0076) and assumes ONLY staging's zuz-deploy. It no longer trusts deploy.yml on environment:staging (T-0076):
#                          see zuz-github-staging-deploy. Until var.staging_deploy_cutover is true (T-0090) it keeps that one subject
#                          and staging's state, transitionally.
#   zuz-github-release  (var.release_role_name)  subject: release.yml on main, exactly one StringEquals value (T-0086). The only role
#                          that may push to the release repositories (var.release_repository_arns, zuz/*); it reads them for the scan
#                          gate and the SBOM, logs in to ECR, reads Inspector findings and the registry's scan type, and creates (never
#                          overwrites) the release record /zuz/release/images/<tag> (T-0087), and nothing else: no role to assume, no
#                          state, no DNS, no KMS. The only role that may write the record; zuz-github-ci and zuz-github-ci-prod only
#                          read it, and the plan and staging-deploy roles have nothing on it. A pull-request job cannot get it, so a pull request can no longer
#                          push an image under a release tag (sha-<12 hex>) before release-on-merge reaches that commit. The release
#                          repositories' own policy (modules/ecr-repositories) denies every other principal the push as well.
#   zuz-github-ci-prod  (var.prod_role_name)  NOT a GitHub role (T-0078): once var.prod_pipeline_cutover is true it trusts exactly one
#                          AWS principal, the prod pipeline's deploy build role (var.prod_pipeline_deploy_role_arn, T-0084, in prod's
#                          account), for sts:AssumeRole, and nothing else: no Federated principal, no OIDC subject. Before the cut-over
#                          it keeps T-0074's closed trust (an Allow to the account root, overridden by a Deny of every principal). Its permissions are unchanged (prod's Terraform state, the
#                          release record, the listed hosted zones, the prod deploy role and staging's). It keeps its name, so the
#                          deploy roles in envs/prod and envs/staging, which trust it by ARN, need no change. Prod is reached only
#                          through the pipeline's manual approval (T-0096), never from GitHub.
#   zuz-github-prod-handoff (var.handoff_role_name)  subject: release.yml on main, exactly one StringEquals value (T-0078; the release
#                          role trusts the same subject, a different role). One permission: sts:AssumeRole on the prod pipeline's
#                          starter role (var.prod_pipeline_starter_role_arn, T-0084), which may only start that pipeline and read its
#                          executions. No codepipeline action, no state, no prod deploy role here: GitHub proposes a tag, never deploys.
#
#   zuz-github-staging-deploy (var.staging_deploy_role_name)  subject: deploy.yml on environment:staging from main, exactly one
#                          StringEquals value, and nothing else (T-0076). Why its own role: every pull-request preview job assumes
#                          zuz-github-ci and through it staging's zuz-deploy, and inside zuz-deploy nothing unforgeable tells a preview
#                          from the staging deploy (session tags and source identity are the caller's choice). The staging deploy record
#                          the prod soak gate reads (/zuz/staging/deployed-*, deploy-in-progress) is therefore written by a role only this
#                          one may assume (staging's zuz-deploy-record, T-0089), and this role alone writes staging's Terraform state.
#                          It assumes staging's zuz-deploy and zuz-deploy-record, reads/writes envs/staging.tfstate and changes records
#                          only under the staging domain: no ECR, no Inspector, no preview or prod state, no release record. The trust
#                          pins ref:refs/heads/main and deploy.yml@refs/heads/main: the GitHub environments have no protection rules on
#                          this plan, so the ref pin is the only thing stopping a branch that edits deploy.yml and declares
#                          `environment: staging` from getting the role.
#
#   zuz-github-plan     (var.plan_role_name)  subject: terraform-plan.yml on a pull request, and nothing else (T-0094, T-0074). Read-only:
#                          reads staging's state object (no write, no lock-table write), assumes ONLY staging's zuz-plan (ReadOnlyAccess with
#                          data reads denied) and reads the listed hosted zones. A pull request's code runs with it, so these permissions are
#                          the main control.
#
#   zuz-github-preview-app (var.preview_app_role_name)  subject: preview-app.yml on main, exactly one StringEquals value per entry of
#                          var.preview_app_subjects (T-1482). The standing preview API (infra/preview with standing = true) deploys as this
#                          role, not as zuz-github-ci: every pull-request preview job holds that one and, inside staging's zuz-deploy,
#                          can reach any state object it lists, so the standing preview's state, preview/app.tfstate, is its own and
#                          zuz-github-ci's keys narrow to preview/pr-*. It pushes to the standing repositories (zuz-preview-standing/*,
#                          var.standing_repository_arns, T-1534) only and none of zuz-preview/*, so no pull-request job can plant the
#                          standing-<sha> image it would run (ECR has no image-tag condition); reads
#                          and writes exactly preview/app.tfstate (and its lock items), assumes staging's zuz-deploy, uses the state key and
#                          changes exactly one Route 53 name, preview.<staging domain>. No release repository, no record, no prod.
#
# Subject shape (T-0074, T-1531). The repository's OIDC subject template is customised (an owner step, docs/setup/release.md) to the claim keys
# in local.subject_claim_keys, and GitHub forces immutable claims on this repository (created or renamed after 2026-07-15), so the `repo`
# claim carries the owner and repository ids. VERIFIED 2026-12-13 with the T-0074 step-3 probe (PRs #946 and #947, docs/setup/release.md):
# the `sub` of every kind of job is
#   repo:<owner>@<owner id>/<repo>@<repository id>:<context>:ref:<ref>:job_workflow_ref:<owner>/<repo>/.github/workflows/<file>@<ref>
# where <context> is GitHub's default one (ref:refs/heads/<branch>, pull_request or environment:<name>). `repo` is var.github_repository_subject,
# an exact value; job_workflow_ref keeps the plain names (var.github_repository). A trust that names the workflow file and the ref therefore
# refuses a job from another workflow or another branch, including one that declares the same environment.
# A pull request's ref is refs/pull/<n>/merge (a closed, unmerged one too), so the pull-request subjects are StringLike patterns whose only
# wildcard is that number. A pull request that was MERGED and then closed (or labelled) carries the BASE branch as its ref: pull_request:ref:
# refs/heads/main and preview.yml@refs/heads/main, one more exact StringEquals value for preview.yml alone (local.pull_request_base_subject_format,
# T-1531), which only preview.yml's teardown uses (its deploy job never runs for a merged PR). Every other subject is an exact StringEquals value.
#
# StringLike's `*` matches ANY run of characters, `:` and `/` included, so refs/pull/*/merge would also match a ref such as
# refs/pull/1:environment:x/merge. It is safe only because GitHub, not the workflow, sets `ref`, and GitHub encodes a `:` inside a claim
# value as %3A, so no token can smuggle extra `:`-separated fields through the PR number.
#
# Prod (T-0074 review, T-0078): the prod role trusts no GitHub OIDC subject at all, whatever the repository's template, because its
# trust names no Federated principal: resetting the template to GitHub's default (use_default=true), an admin's reset, or an apply
# before the template is set gives no job a way into prod. Its one trusted principal is the prod pipeline's deploy build role (after
# the cut-over) or nobody (before it); a precondition below fails the plan if the prod trust is ever anything else. The module also refuses a non-prod or plan subject that
# would match a prod subject.
#
# What a subject cannot do: it pins the workflow file's PATH and ref, not its contents. Whoever can push to main, or open a pull request,
# can change the workflow file the subject names: a hostile pull request that edits preview.yml gets the read-write non-prod role (and
# one that edits terraform-plan.yml the read-only plan role). That is accepted because previews are already pull-request controlled; the
# roles' permissions remain the main control. Naming the workflow narrows which runs get a role (another branch, another workflow, a
# recreated environment); it does not make a hostile pull request or a direct push to main safe.

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  # The state lock table's LockID is "<bucket>/<key>" (and "<bucket>/<key>-md5" for the digest), which dynamodb:LeadingKeys can scope.
  state_bucket_name = replace(var.state_bucket_arn, "/^arn:[^:]*:s3:::/", "")
  # The prod deploy role is the one the non-prod role must never list; the prod role gets it and staging's (the prod gate).
  prod_assumable_role_arns = distinct(concat([var.prod_deploy_role_arn], var.assumable_role_arns))
  # Names the non-prod role may change in the shared zone: the staging domain and everything under it (preview hostnames, ACM validation).
  staging_record_names = [var.staging_domain, "*.${var.staging_domain}"]

  # GitHub's DEFAULT-shape prod subject. No role trusts it (the prod role trusts no GitHub subject: see the header); it is kept only as
  # a probe that no non-prod or plan subject may match, because a reset of the template would bring this shape back.
  prod_default_subject = "repo:${var.github_repository_subject}:environment:prod"
  # The same default in the PLAIN-name shape (T-1531): a template reset on a repository without forced immutable claims would render it.
  # Built with format() so no `repo:<plain name>:` literal exists in this module (the card's rg check); also a probe, never trusted.
  prod_plain_default_subject = format("repo:%s:environment:prod", var.github_repository)
  # Before the cut-over (T-0078) the prod trust is T-0074's: one Allow to club-shared's own root (so IAM accepts the document),
  # overridden by a Deny of every way into a role for every principal.
  account_root_arn    = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"
  prod_denied_actions = ["sts:AssumeRole", "sts:AssumeRoleWithSAML", "sts:AssumeRoleWithWebIdentity", "sts:SetSourceIdentity", "sts:TagSession"]
  # The one principal the prod trust's Allow names: the deploy build role after the cut-over, the (denied) account root before it.
  prod_trusted_principal = var.prod_pipeline_cutover ? var.prod_pipeline_deploy_role_arn : local.account_root_arn

  # The handoff role (T-0078): release.yml as a job without an environment, from main, one exact StringEquals value.
  handoff_subject = format(local.main_subject_format, "release.yml")

  # ---- subject shape (T-0074) ----
  # The claim keys of the repository's OIDC subject template, in order: the owner PUTs exactly this list (docs/setup/release.md).
  subject_claim_keys = ["repo", "context", "ref", "job_workflow_ref"]
  workflow_path      = "${var.github_repository}/.github/workflows"
  main_ref           = "refs/heads/main"
  # A pull_request run's ref is refs/pull/<number>/merge; the number is the pattern's only wildcard.
  pull_request_ref = "refs/pull/*/merge"

  # The formats below are the subject shapes verified on 2026-12-13 (header); release.md's step-3 comparison checks real tokens against them.
  # format(local.main_subject_format, "<file>"): a job WITHOUT an environment, from main, running that workflow file (the release role
  # trusts format(local.main_subject_format, "release.yml"), T-0086; T-0078's handoff role, a different role, trusts the same).
  main_subject_format = "repo:${var.github_repository_subject}:ref:${local.main_ref}:ref:${local.main_ref}:job_workflow_ref:${local.workflow_path}/%s@${local.main_ref}"
  # format(local.environment_subject_format, "<environment>", "<file>"): a job on that GitHub environment, from main, running that file.
  environment_subject_format = "repo:${var.github_repository_subject}:environment:%s:ref:${local.main_ref}:job_workflow_ref:${local.workflow_path}/%s@${local.main_ref}"
  # format(local.pull_request_subject_pattern_format, "<file>"): a pull_request job (no environment) running that file. StringLike only.
  pull_request_subject_pattern_format = "repo:${var.github_repository_subject}:pull_request:ref:${local.pull_request_ref}:job_workflow_ref:${local.workflow_path}/%s@${local.pull_request_ref}"
  # format(local.pull_request_base_subject_format, "<file>"): a pull_request job on a pull request that is already MERGED (closed, labelled):
  # GitHub's ref is the base branch, not refs/pull/<n>/merge (verified 2026-12-13, PR #947). Exact; used for local.preview_workflow only.
  pull_request_base_subject_format = "repo:${var.github_repository_subject}:pull_request:ref:${local.main_ref}:job_workflow_ref:${local.workflow_path}/%s@${local.main_ref}"
  # The one workflow whose teardown on a merged pull request is trusted (preview.yml's destroy job, T-1384).
  preview_workflow = "preview.yml"

  # Before the cut-over (var.staging_deploy_cutover false, T-0076) the non-prod role also keeps its pre-T-0076 trust of deploy.yml on
  # environment:staging and staging's state, so applying envs/shared before deploy.yml moves to the staging-deploy role (T-0090)
  # breaks no staging deploy. The variables themselves refuse both at all times; only this transitional grant adds them.
  ci_exact_subjects = distinct(concat([
    for s in var.ci_workflow_subjects : (
      s.context == "ref:${local.main_ref}"
      ? format(local.main_subject_format, s.workflow)
      : format(local.environment_subject_format, trimprefix(s.context, "environment:"), s.workflow)
    ) if s.context != "pull_request"
    ],
    # T-1531: preview.yml's teardown for a merged-then-closed pull request, only when the preview.yml pull-request entry exists.
    [for s in var.ci_workflow_subjects : format(local.pull_request_base_subject_format, s.workflow) if s.workflow == local.preview_workflow && s.context == "pull_request"],
  var.staging_deploy_cutover ? [] : [local.staging_deploy_subject]))
  ci_state_object_keys = var.staging_deploy_cutover ? var.state_object_keys : distinct(concat(var.state_object_keys, var.staging_deploy_state_object_keys))
  ci_pull_request_patterns = distinct([
    for s in var.ci_workflow_subjects : format(local.pull_request_subject_pattern_format, s.workflow) if s.context == "pull_request"
  ])

  # Fixed here too: the plan role is for terraform-plan.yml on pull requests alone, and adding it widens no other role's trust.
  plan_subject_pattern = format(local.pull_request_subject_pattern_format, "terraform-plan.yml")

  # Every subject a prod-environment job could carry: the default shape (template reset, immutable and plain-name) and the customised shape
  # of a prod environment job of either deploy workflow or preview.yml (T-1531) from main, another branch or a pull request. No non-prod or plan subject may match one (preconditions).
  prod_probe_subjects = concat([local.prod_default_subject, local.prod_plain_default_subject], flatten([
    for f in ["deploy.yml", "deploy-web.yml", local.preview_workflow] : [
      format(local.environment_subject_format, "prod", f),
      "repo:${var.github_repository_subject}:environment:prod:ref:refs/heads/other:job_workflow_ref:${local.workflow_path}/${f}@refs/heads/other",
      "repo:${var.github_repository_subject}:environment:prod:ref:refs/pull/1/merge:job_workflow_ref:${local.workflow_path}/${f}@refs/pull/1/merge",
    ]
  ]))
  # IAM StringLike semantics as an anchored RE2 expression: escape the metacharacters, then * is any run and ? any one character.
  ci_subject_regexes = [
    for p in concat(local.ci_exact_subjects, local.ci_pull_request_patterns) :
    "^${replace(replace(replace(p, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"
  ]
  plan_subject_regex = "^${replace(replace(replace(local.plan_subject_pattern, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"

  # ---- the release role (T-0086) ----
  # Fixed here: release.yml as a job without an environment, from main, and nothing else. One exact StringEquals value.
  release_subject = format(local.main_subject_format, "release.yml")
  # Jobs that must NOT get the role: release.yml from a pull request or another branch, on an environment, and another workflow on main.
  release_refused_probes = [
    "repo:${var.github_repository_subject}:pull_request:ref:refs/pull/1/merge:job_workflow_ref:${local.workflow_path}/release.yml@refs/pull/1/merge",
    "repo:${var.github_repository_subject}:ref:refs/heads/other:ref:refs/heads/other:job_workflow_ref:${local.workflow_path}/release.yml@refs/heads/other",
    format(local.environment_subject_format, "staging", "release.yml"),
    format(local.main_subject_format, "preview.yml"),
    format(local.main_subject_format, "deploy.yml"),
  ]

  # ECR actions (T-0086). Push: only the release role on the release repositories, only the non-prod role on the preview repositories.
  ecr_push_actions = ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"]
  # What deploy.yml's verify job (non-prod role) needs on a release repository: read only.
  ecr_read_actions = [
    "ecr:BatchCheckLayerAvailability",
    "ecr:BatchGetImage",
    "ecr:DescribeImages",
    "ecr:DescribeRepositories",
    "ecr:GetDownloadUrlForLayer",
    "ecr:ListImages",
  ]

  # ---- the standing preview's role (T-1482) ----
  # Fixed here: preview-app.yml as a job without an environment, from main (var.preview_app_subjects), one exact StringEquals value each.
  preview_app_subjects = distinct([for s in var.preview_app_subjects : format(local.main_subject_format, s.workflow)])
  # The one state object (and, as "<key>*", its lock and digest items) and the one DNS name the role reaches.
  preview_app_state_key = "preview/app.tfstate"
  preview_app_dns_name  = "preview.${var.staging_domain}"
  # Jobs that must NOT get the role: preview-app.yml from a pull request or another branch, on an environment, and other workflows on main.
  preview_app_refused_probes = [
    "repo:${var.github_repository_subject}:pull_request:ref:refs/pull/1/merge:job_workflow_ref:${local.workflow_path}/preview-app.yml@refs/pull/1/merge",
    "repo:${var.github_repository_subject}:ref:refs/heads/other:ref:refs/heads/other:job_workflow_ref:${local.workflow_path}/preview-app.yml@refs/heads/other",
    format(local.environment_subject_format, "staging", "preview-app.yml"),
    format(local.main_subject_format, "preview.yml"),
    format(local.main_subject_format, "release.yml"),
  ]

  # ---- the staging-deploy role (T-0076) ----
  # Fixed here, like the plan role's: deploy.yml on the staging environment, from main, and nothing else. One exact StringEquals value.
  staging_deploy_subject = format(local.environment_subject_format, "staging", "deploy.yml")
  # Jobs that must NOT get the role: deploy.yml on environment:staging from a pull request or another branch, and another workflow on
  # environment:staging from main. The trust is checked against them below (and in tests/oidc.tftest.hcl).
  staging_deploy_refused_probes = [
    "repo:${var.github_repository_subject}:environment:staging:ref:refs/pull/1/merge:job_workflow_ref:${local.workflow_path}/deploy.yml@refs/pull/1/merge",
    "repo:${var.github_repository_subject}:environment:staging:ref:refs/heads/other:job_workflow_ref:${local.workflow_path}/deploy.yml@refs/heads/other",
    format(local.environment_subject_format, "staging", "deploy-web.yml"),
    format(local.environment_subject_format, "staging", "preview.yml"),
  ]
}

resource "aws_iam_openid_connect_provider" "github" {
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = var.thumbprints
  tags            = var.tags
}

# Two statements: the exact subjects (StringEquals) and the pull-request patterns (StringLike, the PR number the only wildcard). They
# are separate statements because conditions inside one statement are ANDed.
data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "WorkflowOnMainOrStaging"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.ci_exact_subjects
    }
  }

  dynamic "statement" {
    for_each = length(local.ci_pull_request_patterns) > 0 ? [1] : []
    content {
      sid     = "WorkflowOnPullRequest"
      actions = ["sts:AssumeRoleWithWebIdentity"]
      principals {
        type        = "Federated"
        identifiers = [aws_iam_openid_connect_provider.github.arn]
      }
      condition {
        test     = "StringEquals"
        variable = "token.actions.githubusercontent.com:aud"
        values   = ["sts.amazonaws.com"]
      }
      condition {
        test     = "StringLike"
        variable = "token.actions.githubusercontent.com:sub"
        values   = local.ci_pull_request_patterns
      }
    }
  }
}

# The prod role (T-0078). After the cut-over: exactly one statement, sts:AssumeRole for exactly one AWS principal, the prod pipeline's
# deploy build role; no Federated principal and no condition, so no GitHub token in any subject shape can assume it. IAM refuses a
# trust that names a role that does not exist yet, so the cut-over is applied only once envs/prod-pipeline has created that role
# (var.prod_pipeline_cutover; docs/setup/release.md, "Prod pipeline roles"). Before it: T-0074's Allow to the root plus a Deny of all.
data "aws_iam_policy_document" "trust_prod" {
  statement {
    sid     = var.prod_pipeline_cutover ? "ProdPipelineDeployBuildOnly" : "AccountRootOnlyOverriddenByTheDeny"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [local.prod_trusted_principal]
    }
  }

  dynamic "statement" {
    for_each = var.prod_pipeline_cutover ? [] : [1]
    content {
      sid     = "NoGitHubOrAnyonePathToProd"
      effect  = "Deny"
      actions = local.prod_denied_actions
      # T-1366: a TRUST policy refuses the bare "Principal": "*" that type "*" renders (MalformedPolicyDocument: invalid principal "STAR").
      # {"AWS": "*"} is accepted and still matches every principal. Resource policies (S3, ECR, KMS) keep type "*".
      principals {
        type        = "AWS"
        identifiers = ["*"]
      }
    }
  }
}

resource "aws_iam_role" "ci" {
  name                 = var.role_name
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = length(local.ci_exact_subjects) > 0 && alltrue([for r in local.ci_subject_regexes : alltrue([for p in local.prod_probe_subjects : !can(regex(r, p))])])
      error_message = "ci_workflow_subjects needs at least one main or staging entry, and no non-prod subject may match a prod subject in either shape: prod is never reached through the non-prod role (T-0070, T-0074)."
    }
  }
}

resource "aws_iam_role" "ci_prod" {
  name                 = var.prod_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_prod.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = var.prod_role_name != var.role_name
      error_message = "prod_role_name must differ from role_name: prod gets its own role (T-0070)."
    }
    precondition {
      condition     = !contains(local.prod_assumable_role_arns, var.staging_record_role_arn)
      error_message = "the prod role must not list staging's zuz-deploy-record: only the staging-deploy role may assume it (T-0076)."
    }
    # Fails the plan unless the prod trust is exactly one Allow of sts:AssumeRole for one AWS principal (the deploy build role after the
    # cut-over, the root before it) with no condition, plus, before the cut-over only, the Deny of every principal (T-0074, T-0078).
    precondition {
      condition = length(data.aws_iam_policy_document.trust_prod.statement) == (var.prod_pipeline_cutover ? 1 : 2) && length([
        for st in data.aws_iam_policy_document.trust_prod.statement : st
        if st.effect == "Allow" && toset(st.actions) == toset(["sts:AssumeRole"]) && try(length(st.condition), 0) == 0 &&
        try(length(st.not_actions), 0) == 0 && try(length(st.not_principals), 0) == 0 && length(try(tolist(st.principals), [])) == 1 &&
        alltrue([for p in try(tolist(st.principals), []) : p.type == "AWS" && toset(p.identifiers) == toset([local.prod_trusted_principal])])
        ]) == 1 && (var.prod_pipeline_cutover || length([
          for st in data.aws_iam_policy_document.trust_prod.statement : st
          if st.effect == "Deny" && length(setsubtract(toset(local.prod_denied_actions), toset(st.actions))) == 0 && try(length(st.condition), 0) == 0 &&
          alltrue([for p in try(tolist(st.principals), []) : p.type == "AWS" && toset(p.identifiers) == toset(["*"])])
      ]) == 1)
      error_message = "the prod role's trust must be one Allow of sts:AssumeRole for the prod pipeline's deploy build role alone (after the cut-over), or T-0074's root Allow plus a Deny of every principal (before it): never a GitHub OIDC subject (T-0074, T-0096, T-0078)."
    }
    # The deploy build and starter roles live in prod's account, never in this one: a role here could be created by anyone with IAM
    # rights in club-shared and would bypass the pipeline's approval.
    precondition {
      condition     = !contains([for a in [var.prod_pipeline_deploy_role_arn, var.prod_pipeline_starter_role_arn] : split(":", a)[4]], data.aws_caller_identity.current.account_id)
      error_message = "prod_pipeline_deploy_role_arn and prod_pipeline_starter_role_arn must be roles in prod's account, not in this (the shared) account (T-0078)."
    }
  }
}

data "aws_iam_policy_document" "ci" {
  # T-0086: the non-prod role pushes previews only (preview.yml builds zuz-preview/<app>), and checks whether a preview tag is already
  # there before it pushes (the preview repositories are IMMUTABLE, so a rerun of the same commit skips instead).
  statement {
    sid       = "EcrPreviewPush"
    actions   = concat(local.ecr_push_actions, local.ecr_read_actions)
    resources = var.preview_repository_arns
  }

  # T-0086: the release repositories are read only for this role (deploy.yml's verify job checks a release tag exists). No push, no
  # delete, no policy, lifecycle or mutability change: the release repositories' own policy denies those to this role as well.
  statement {
    sid       = "EcrReleaseRead"
    actions   = local.ecr_read_actions
    resources = var.release_repository_arns
  }

  # T-1309: deploy.yml's verify job waits until every digest of the release record is in the replica of the release repositories
  # (T-1319), in another region, so those repositories are other ARNs. Describe only (the wait looks digests up and does nothing else);
  # never a push, and never on the pull-request previews. Absent while no replica is configured.
  dynamic "statement" {
    for_each = length(var.release_replica_repository_arns) > 0 ? [1] : []
    content {
      sid       = "EcrReleaseReplicaDescribe"
      actions   = ["ecr:DescribeImages"]
      resources = var.release_replica_repository_arns
    }
  }

  # T-0087: reads the release record (the digests of a release tag) for deploy.yml; never writes it.
  statement {
    sid       = "ReleaseRecordRead"
    actions   = ["ssm:GetParameter"]
    resources = [var.release_record_parameter_arn]
  }

  # GetAuthorizationToken is account-scoped and only accepts "*" as a resource.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # Staging's zuz-deploy only: the variable's validation refuses prod's deploy role (T-0070) and staging's zuz-deploy-record (T-0076).
  statement {
    sid       = "AssumeDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = var.assumable_role_arns
  }

  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    # Listing is limited to the role's own keys (a request with no prefix, such as a missing-object lookup, carries no key to refuse).
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = concat([for k in local.ci_state_object_keys : "${k}*"], ["env:/*"])
    }
  }

  # Only the keys this role's jobs use: the previews' (preview/pr-*.tfstate). Staging's state is written by the staging-deploy role
  # alone (T-0076), and prod's object is not reachable from a pull request or from main (T-0070); the prod role below has it.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for k in local.ci_state_object_keys : "${var.state_bucket_arn}/${k}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own states' items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [for k in local.ci_state_object_keys : "${local.state_bucket_name}/${k}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.state_kms_key_arn]
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone"]
      resources = var.hosted_zone_arns
      # Only staging's and the previews' names: a pull request cannot repoint prod's api/app/webhooks records or MX/CAA, nor get a
      # certificate validated for them (T-0070). The condition applies to ChangeResourceRecordSets; the read actions carry no names.
      condition {
        test     = "ForAllValues:StringLike"
        variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
        values   = local.staging_record_names
      }
    }
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "ci" {
  name   = "${var.role_name}-permissions"
  role   = aws_iam_role.ci.id
  policy = data.aws_iam_policy_document.ci.json
}

# ---- the prod role ---------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "ci_prod" {
  # T-0087: reads the release record (the digests of a release tag) for the prod deploy; never writes it.
  statement {
    sid       = "ReleaseRecordRead"
    actions   = ["ssm:GetParameter"]
    resources = [var.release_record_parameter_arn]
  }

  statement {
    sid       = "AssumeDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = local.prod_assumable_role_arns
  }

  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    # Listing is limited to the role's own keys (a request with no prefix, such as a missing-object lookup, carries no key to refuse).
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = concat([for k in var.prod_state_object_keys : "${k}*"], ["env:/*"])
    }
  }

  # Prod's state object only.
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for k in var.prod_state_object_keys : "${var.state_bucket_arn}/${k}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own states' items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [for k in var.prod_state_object_keys : "${local.state_bucket_name}/${k}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.state_kms_key_arn]
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone"]
      resources = var.hosted_zone_arns
    }
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "ci_prod" {
  name   = "${var.prod_role_name}-permissions"
  role   = aws_iam_role.ci_prod.id
  policy = data.aws_iam_policy_document.ci_prod.json
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------
# terraform-plan.yml plans staging from a pull request with this role. It reads staging's state (GetObject, and the lock table's
# "-md5" digest item, which the S3 backend reads with every state read) and may assume staging's zuz-plan, nothing more. There is
# no PutObject, no lock write, no deploy role: a pull request that changes the workflow still cannot change staging through it.

data "aws_iam_policy_document" "trust_plan" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # terraform-plan.yml on a pull request; the PR number is the only wildcard (T-0074).
    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.plan_subject_pattern]
    }
  }
}

resource "aws_iam_role" "plan" {
  name                 = var.plan_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_plan.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = var.plan_role_name != var.role_name && var.plan_role_name != var.prod_role_name
      error_message = "plan_role_name must differ from role_name and prod_role_name: the read-only plan role is its own role (T-0094)."
    }
    precondition {
      condition     = alltrue([for p in local.prod_probe_subjects : !can(regex(local.plan_subject_regex, p))])
      error_message = "the plan role's subject must match no prod subject (T-0074)."
    }
  }
}

data "aws_iam_policy_document" "plan" {
  # Staging's zuz-plan only (ReadOnlyAccess with data reads denied, envs/staging).
  statement {
    sid       = "AssumeStagingPlanRole"
    actions   = ["sts:AssumeRole"]
    resources = [var.plan_assumable_role_arn]
  }

  # The S3 backend lists the workspace prefix on init; listing is limited to staging's key and the workspace prefix. A plain
  # StringLike (not ForAllValues) refuses a request without a prefix, which would otherwise list every key, prod's included.
  statement {
    sid       = "TerraformStateBucket"
    actions   = ["s3:ListBucket"]
    resources = [var.state_bucket_arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.plan_state_object_key}*", "env:/*"]
    }
  }

  statement {
    sid       = "TerraformStateRead"
    actions   = ["s3:GetObject"]
    resources = ["${var.state_bucket_arn}/${var.plan_state_object_key}"]
  }

  # Read the state's digest item only (plan runs with -lock=false): no PutItem, no DeleteItem, no other key.
  statement {
    sid       = "TerraformStateDigestRead"
    actions   = ["dynamodb:GetItem"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["${local.state_bucket_name}/${var.plan_state_object_key}-md5"]
    }
  }

  statement {
    sid       = "TerraformStateKeyDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [var.state_kms_key_arn]
  }

  # Staging's records live in the shared zone; refreshing them reads the zone.
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetHostedZone", "route53:ListResourceRecordSets"]
      resources = var.hosted_zone_arns
    }
  }
}

resource "aws_iam_role_policy" "plan" {
  name   = "${var.plan_role_name}-permissions"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.plan.json
}

# ---- the staging-deploy role (T-0076) --------------------------------------------------------------------------------
# deploy.yml's staging job alone (environment:staging, from main) runs as this role. It is the only principal that may assume staging's
# zuz-deploy-record (T-0089), the role that writes the deploy record the prod soak gate reads, and the only one that writes staging's
# Terraform state. No pull-request job can assume it: the trust is one exact subject, pinned to main and to deploy.yml on main.

data "aws_iam_policy_document" "trust_staging_deploy" {
  statement {
    sid     = "DeployYmlOnStagingFromMain"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.staging_deploy_subject]
    }
  }
}

resource "aws_iam_role" "staging_deploy" {
  name                 = var.staging_deploy_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_staging_deploy.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = !contains([var.role_name, var.prod_role_name, var.plan_role_name], var.staging_deploy_role_name)
      error_message = "staging_deploy_role_name must differ from role_name, prod_role_name and plan_role_name: the staging deploy has its own role (T-0076)."
    }
    # The ref pin (T-0076): the GitHub environments have no protection rules on this plan, so only the ref keeps a branch or a pull
    # request that edits deploy.yml and declares `environment: staging` out.
    precondition {
      condition = (
        strcontains(local.staging_deploy_subject, ":environment:staging:ref:refs/heads/main:") &&
        endswith(local.staging_deploy_subject, "/.github/workflows/deploy.yml@refs/heads/main") &&
        !can(regex("[*?]", local.staging_deploy_subject)) &&
        !contains(local.staging_deploy_refused_probes, local.staging_deploy_subject)
      )
      error_message = "the staging-deploy role trusts exactly deploy.yml on environment:staging, pinned to refs/heads/main, with no wildcard (T-0076)."
    }
    # After the cut-over no other GitHub role trusts the staging deploy's subject: the non-prod role (its exact subjects and its
    # pull-request patterns) and the plan role (the prod role trusts no GitHub subject at all). Before it, the non-prod role keeps that
    # one subject on purpose (local.ci_exact_subjects); the plan role never has it.
    precondition {
      condition     = !anytrue([for r in concat(var.staging_deploy_cutover ? local.ci_subject_regexes : [], [local.plan_subject_regex]) : can(regex(r, local.staging_deploy_subject))])
      error_message = "no subject or pattern of the non-prod or plan role may match deploy.yml on environment:staging: only the staging-deploy role is trusted with it (T-0076)."
    }
    precondition {
      condition     = !anytrue([for p in local.prod_probe_subjects : p == local.staging_deploy_subject])
      error_message = "the staging-deploy role's subject must not be a prod subject (T-0076)."
    }
  }
}

data "aws_iam_policy_document" "staging_deploy" {
  # Staging's zuz-deploy and zuz-deploy-record, nothing in prod's account (the variable's validation).
  statement {
    sid       = "AssumeStagingDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = var.staging_deploy_assumable_role_arns
  }

  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    # Listing is limited to the role's own keys (a request with no prefix, such as a missing-object lookup, carries no key to refuse).
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = concat([for k in var.staging_deploy_state_object_keys : "${k}*"], ["env:/*"])
    }
  }

  # Staging's state object only: no preview state, no prod state.
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for k in var.staging_deploy_state_object_keys : "${var.state_bucket_arn}/${k}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own state's items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [for k in var.staging_deploy_state_object_keys : "${local.state_bucket_name}/${k}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.state_kms_key_arn]
  }

  # envs/staging writes its records in the shared zone with the caller's own credentials (its `dns` provider): staging's names only,
  # the same condition as the non-prod role's.
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone"]
      resources = var.hosted_zone_arns
      condition {
        test     = "ForAllValues:StringLike"
        variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
        values   = local.staging_record_names
      }
    }
  }

  # Waiting for a record change to propagate (GetChange, the only action with change/* resources); no record names are involved.
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "staging_deploy" {
  name   = "${var.staging_deploy_role_name}-permissions"
  role   = aws_iam_role.staging_deploy.id
  policy = data.aws_iam_policy_document.staging_deploy.json
}

# ---- the release role (T-0086) ---------------------------------------------------------------------------------------
# release.yml on main alone runs as this role: the only role that may push to the release repositories (zuz/*). Before T-0086 every
# release image was pushed by the non-prod role, which every pull-request preview job also assumes, so a pull request could push an
# image under the tag of a main commit not yet released, and release.yml would then skip it as "already in ECR". The trust is one exact
# subject pinned to main and release.yml@main; the GitHub `main` branch has no protection on this plan, so whoever can push to main can
# still change release.yml (accepted, as for every workflow on main: docs/setup/release.md).

data "aws_iam_policy_document" "trust_release" {
  statement {
    sid     = "ReleaseYmlOnMain"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.release_subject]
    }
  }
}

resource "aws_iam_role" "release" {
  name                 = var.release_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_release.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = !contains([var.role_name, var.prod_role_name, var.plan_role_name, var.staging_deploy_role_name], var.release_role_name)
      error_message = "release_role_name must differ from role_name, prod_role_name, plan_role_name and staging_deploy_role_name: the release has its own role (T-0086)."
    }
    # envs/shared denies every role/zuz-* the repository-admin actions (T-0075); a CI role outside that prefix would not be denied them.
    precondition {
      condition     = alltrue([for n in [var.role_name, var.prod_role_name, var.plan_role_name, var.staging_deploy_role_name, var.release_role_name] : startswith(n, "zuz-")])
      error_message = "every CI role's name starts with zuz-, so the repositories' admin Deny (role/zuz-*) covers it (T-0086)."
    }
    precondition {
      condition = (
        local.release_subject == "repo:${var.github_repository_subject}:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:${local.workflow_path}/release.yml@refs/heads/main" &&
        !can(regex("[*?]", local.release_subject)) && !contains(local.release_refused_probes, local.release_subject)
      )
      error_message = "the release role trusts exactly release.yml on main, pinned to refs/heads/main, with no wildcard (T-0086)."
    }
    # No other GitHub role trusts the release subject: the non-prod role's subjects and patterns (its variable refuses release.yml, and
    # this holds before T-0090's cut-over too), the plan role's pattern and the staging-deploy role's subject.
    precondition {
      condition     = !anytrue([for r in concat(local.ci_subject_regexes, [local.plan_subject_regex]) : can(regex(r, local.release_subject))]) && local.release_subject != local.staging_deploy_subject && !contains(local.prod_probe_subjects, local.release_subject)
      error_message = "no subject or pattern of another role may match release.yml on main: only the release role is trusted with it (T-0086)."
    }
  }
}

data "aws_iam_policy_document" "release" {
  # Push to the release repositories only. No delete, no policy, lifecycle or mutability change: the release role needs to push, never
  # to change a repository (and the repositories' admin Deny refuses those to every role/zuz-*).
  statement {
    sid       = "EcrReleasePush"
    actions   = local.ecr_push_actions
    resources = var.release_repository_arns
  }

  # release.yml reads what it pushed: the existing-tag check and the digest (DescribeImages), Buildx's layer check, the SBOM pull and
  # the referrer lookup (BatchGetImage, GetDownloadUrlForLayer, ListImages) and the scan wait (DescribeImageScanFindings).
  statement {
    sid = "EcrReleaseRead"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:DescribeImageScanFindings",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:ListImages",
    ]
    resources = var.release_repository_arns
  }

  # GetAuthorizationToken is account-scoped and only accepts "*" as a resource.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # The release's scan wait and scan gate read Amazon Inspector (T-0049; moved here from the non-prod role by T-0086, the release job is
  # its only user). ListFindings serves BOTH ECR's DescribeImageScanFindings (under ENHANCED scanning ECR makes its Inspector call as
  # the caller's principal, through forward access sessions) AND release.yml's own `aws inspector2 list-findings` gate, so it is not
  # "gate only" and must not be removed as such. ListCoverage (T-1539) serves the ECR call. Both are account-scoped List actions with
  # no resource type, so IAM accepts only "*" (they filter by repository in the request, not in IAM).
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "InspectorReadScan"
    actions   = ["inspector2:ListCoverage", "inspector2:ListFindings"]
    resources = ["*"]
  }

  # Reads the registry's scan type so the gate refuses to pass when scanning is not enhanced (T-0049). Account-scoped.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrRegistryScanningRead"
    actions   = ["ecr:GetRegistryScanningConfiguration"]
    resources = ["*"]
  }

  # The release record (T-0087): release.yml's record job creates /zuz/release/images/<tag> once and reads it back; the image job reads
  # it on a rerun. The only write grant on the record in this module. No delete, label, tag or policy action.
  statement {
    sid       = "ReleaseRecordWrite"
    actions   = ["ssm:GetParameter", "ssm:PutParameter"]
    resources = [var.release_record_parameter_arn]
  }

  # Create, never overwrite: PutParameter with Overwrite=true is refused (ssm:Overwrite, which AWS documents for exactly this), so the
  # release role cannot change a record once written, even from a changed release.yml on main.
  statement {
    sid       = "ReleaseRecordNeverOverwritten"
    effect    = "Deny"
    actions   = ["ssm:PutParameter"]
    resources = [var.release_record_parameter_arn]
    condition {
      test     = "StringEquals"
      variable = "ssm:Overwrite"
      values   = ["true"]
    }
  }
}

resource "aws_iam_role_policy" "release" {
  name   = "${var.release_role_name}-permissions"
  role   = aws_iam_role.release.id
  policy = data.aws_iam_policy_document.release.json
}

# ---- the handoff role (T-0078) ---------------------------------------------------------------------------------------
# release.yml's handoff job (T-0079) proposes a tested tag to the AWS prod pipeline: it assumes this role, then the pipeline's starter
# role (T-0084), which may only StartPipelineExecution, GetPipelineExecution and ListPipelineExecutions on that one pipeline. This role
# itself has no codepipeline action and nothing of prod: the starter role is its only reach.

data "aws_iam_policy_document" "trust_handoff" {
  statement {
    sid     = "ReleaseYmlOnMain"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.handoff_subject]
    }
  }
}

data "aws_iam_policy_document" "handoff" {
  statement {
    sid       = "AssumeProdPipelineStarter"
    actions   = ["sts:AssumeRole"]
    resources = [var.prod_pipeline_starter_role_arn]
  }
}

resource "aws_iam_role" "handoff" {
  name                 = var.handoff_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_handoff.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = startswith(var.handoff_role_name, "zuz-") && !contains([var.role_name, var.prod_role_name, var.plan_role_name, var.staging_deploy_role_name, var.release_role_name], var.handoff_role_name)
      error_message = "handoff_role_name must start with zuz- and differ from every other role name: the handoff has its own role (T-0078)."
    }
    precondition {
      condition = (
        local.handoff_subject == "repo:${var.github_repository_subject}:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:${local.workflow_path}/release.yml@refs/heads/main" &&
        !contains(local.release_refused_probes, local.handoff_subject) && !contains(local.prod_probe_subjects, local.handoff_subject)
      )
      error_message = "the handoff role trusts exactly release.yml on main, pinned to refs/heads/main, with no wildcard and no environment (T-0078)."
    }
  }
}

resource "aws_iam_role_policy" "handoff" {
  name   = "${var.handoff_role_name}-permissions"
  role   = aws_iam_role.handoff.id
  policy = data.aws_iam_policy_document.handoff.json
}

# ---- the standing preview's role (T-1482) ----------------------------------------------------------------------------
# preview-app.yml on main alone runs as this role. The standing preview API (infra/preview, standing = true) was a stack any
# pull-request job's role could rewrite once it shared the previews' state keys; now its state object preview/app.tfstate is this role's
# alone (zuz-github-ci's keys are preview/pr-*) and the trust is one exact subject pinned to main and preview-app.yml@main. The role
# reaches staging's zuz-deploy like zuz-github-ci does, so a pull-request job can still change the RESOURCES the standing state
# describes (accepted, non-prod, simulated vendors: T-1482); what it can no longer do is read or rewrite the state itself.

data "aws_iam_policy_document" "trust_preview_app" {
  statement {
    sid     = "PreviewAppYmlOnMain"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.preview_app_subjects
    }
  }
}

resource "aws_iam_role" "preview_app" {
  name                 = var.preview_app_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_preview_app.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = !contains([var.role_name, var.prod_role_name, var.plan_role_name, var.staging_deploy_role_name, var.release_role_name, var.handoff_role_name], var.preview_app_role_name)
      error_message = "preview_app_role_name must differ from every other CI role's name: the standing preview has its own role (T-1482)."
    }
    # envs/shared denies every role/zuz-* the repository-admin actions (T-0075); a CI role outside that prefix would not be denied them.
    precondition {
      condition     = startswith(var.preview_app_role_name, "zuz-")
      error_message = "the preview-app role's name starts with zuz-, so the repositories' admin Deny (role/zuz-*) covers it (T-1482)."
    }
    precondition {
      condition = (
        length(local.preview_app_subjects) > 0 &&
        alltrue([for v in local.preview_app_subjects : strcontains(v, ":ref:${local.main_ref}:ref:${local.main_ref}:") && endswith(v, "/.github/workflows/preview-app.yml@${local.main_ref}") && !can(regex("[*?]", v))]) &&
        !anytrue([for v in local.preview_app_subjects : contains(local.preview_app_refused_probes, v)])
      )
      error_message = "the preview-app role trusts exactly preview-app.yml on main, pinned to refs/heads/main, with no wildcard (T-1482)."
    }
    # No other GitHub role trusts a preview-app subject (the non-prod role's subjects and patterns, the plan role's pattern, the
    # staging-deploy, release and handoff subjects), and none is a prod subject.
    precondition {
      condition = (
        !anytrue([for r in concat(local.ci_subject_regexes, [local.plan_subject_regex]) : anytrue([for v in local.preview_app_subjects : can(regex(r, v))])]) &&
        !anytrue([for v in local.preview_app_subjects : v == local.staging_deploy_subject || v == local.release_subject || v == local.handoff_subject || contains(local.prod_probe_subjects, v)])
      )
      error_message = "no subject or pattern of another role may match preview-app.yml on main: only the preview-app role is trusted with it (T-1482)."
    }
  }
}

data "aws_iam_policy_document" "preview_app" {
  # The standing preview's images go to the standing repositories (zuz-preview-standing/<app>, T-1534), tagged standing-<sha>; the image
  # check is describe-images before the push (the repositories are IMMUTABLE, so a rerun of the same commit skips instead). Nothing of
  # zuz-preview/* here: that is zuz-github-ci's, and what a pull request can push there the standing deploy never runs.
  statement {
    sid       = "EcrStandingPush"
    actions   = concat(local.ecr_push_actions, local.ecr_read_actions)
    resources = var.standing_repository_arns
  }

  # GetAuthorizationToken is account-scoped and only accepts "*" as a resource.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # Staging's zuz-deploy only (the same list as the non-prod role: its variable refuses prod's deploy role and zuz-deploy-record).
  statement {
    sid       = "AssumeDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = var.assumable_role_arns
  }

  # The S3 backend lists the bucket on init; listing is limited to this role's own key and the workspace prefix.
  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = ["${local.preview_app_state_key}*", "env:/*"]
    }
  }

  # The one state object, read and written; never deleted (the standing preview is never destroyed, so the state must not go).
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${var.state_bucket_arn}/${local.preview_app_state_key}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own state's items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = ["${local.state_bucket_name}/${local.preview_app_state_key}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.state_kms_key_arn]
  }

  # infra/preview's aws.dns provider writes the standing hostname's record in the shared zone with the caller's own credentials:
  # exactly one name, preview.<staging domain> (no wildcard, no other preview host, no ACM validation record).
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets"]
      resources = var.hosted_zone_arns
      condition {
        test     = "ForAllValues:StringLike"
        variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
        values   = [local.preview_app_dns_name]
      }
    }
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53ReadZone"
      actions   = ["route53:GetHostedZone", "route53:ListResourceRecordSets"]
      resources = var.hosted_zone_arns
    }
  }

  # Waiting for a record change to propagate (GetChange, the only action with change/* resources); no record names are involved.
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "preview_app" {
  name   = "${var.preview_app_role_name}-permissions"
  role   = aws_iam_role.preview_app.id
  policy = data.aws_iam_policy_document.preview_app.json
}
