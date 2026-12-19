# Checks for modules/oidc (T-0070): the non-prod role (main, pull requests, staging) has no prod subject, no prod deploy role and no
# prod state object. Applied against a mock provider, so nothing is created.
# T-0094: the read-only plan role trusts exactly `pull_request`, reads only staging's state (no write, no lock write), may assume only
# staging's zuz-plan and names nothing of prod; staging's zuz-plan denies every data-reading action (the envs/staging runs at the end).
# T-0074: the repository's subject template is customised (repo, context, ref, job_workflow_ref), so every non-prod and plan subject
# names its workflow file and ref; pull-request subjects are StringLike patterns whose only wildcard is the PR number. The subject
# strings below for push, pull_request and workflow_dispatch jobs are INFERRED from GitHub's one documented (environment) example, not
# documented by GitHub; docs/setup/release.md has the owner compare them with real tokens before any apply. These tests prove the
# module's logic over those strings, not that GitHub issues them. The prod role trusts NO GitHub OIDC subject in any shape (T-0078: one
# Allow for the prod pipeline's deploy build role alone), so neither a template reset nor an apply before the template is set opens prod; no non-prod or plan subject matches a prod
# subject in either shape (IAM's StringLike evaluated here as an anchored regex: `*` matches any run, `:` included).
# T-0076: deploy.yml on environment:staging from main runs as its own role, zuz-github-staging-deploy, the only role that may assume
# staging's zuz-deploy-record and write staging's state; the non-prod role loses that subject and staging's state. The trust is one
# exact subject pinned to refs/heads/main and deploy.yml@refs/heads/main (the GitHub environments have no protection rules).
# T-0086: release.yml on main runs as its own role, zuz-github-release, the only role that may push to the release repositories (zuz/*);
# the non-prod role pushes only the preview repositories (zuz-preview/*) and reads the release ones; no role may change a repository.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::111111111111:role/mock"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  # For the whole-root plan of envs/staging at the end (ARNs are validated at plan time).
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  # arn: envs/shared's module.ecr reads the caller's issuing role through aws_iam_session_context, which validates it (T-0086).
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444", arn = "arn:aws:sts::444444444444:assumed-role/admin/test" }
  }

  # For the envs/shared plans of T-0086 (ARNs are validated at plan time, so they must look real).
  mock_data "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuzime-tfstate" }
  }
  mock_data "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:111111111111:table/zuzime-tfstate-lock" }
  }
  mock_data "aws_kms_alias" {
    defaults = { target_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_route53_zone" {
    defaults = { arn = "arn:aws:route53:::hostedzone/Z000000000000" }
  }
}

# envs/shared's staging account gets a fixed id and prod's is prod_account_id (T-1305), so a pull pattern can be shown to name staging's or prod's account.
override_resource {
  target = aws_organizations_account.member["staging"]
  values = { id = "222222222222" }
}

# envs/staging declares these aliases; the zuz-plan runs below exercise that root, so they are mocked too (unused by the module runs).
mock_provider "aws" {
  alias = "dr"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

# T-1319: envs/shared's aws.ecr_replica provider (the release repositories' replica region), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "ecr_replica"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000003" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/api" }
  }
}

# T-1317: envs/shared's aws.vault provider (zuz-locked's region), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "vault"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

variables {
  github_repository         = "acme/club"
  github_repository_subject = "acme@7/club@9"
  release_repository_arns = [
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api",
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker",
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate",
  ]
  preview_repository_arns = [
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/api",
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/worker",
  ]
  standing_repository_arns = [
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview-standing/api",
    "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview-standing/worker",
  ]
  assumable_role_arns  = ["arn:aws:iam::222222222222:role/zuz-deploy"]
  prod_deploy_role_arn = "arn:aws:iam::333333333333:role/zuz-deploy"
  staging_domain       = "staging.example.com"
  hosted_zone_arns     = ["arn:aws:route53:::hostedzone/Z000000000000"]
  state_bucket_arn     = "arn:aws:s3:::tfstate"
  state_lock_table_arn = "arn:aws:dynamodb:us-east-1:111111111111:table/tfstate-lock"
  state_kms_key_arn    = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"

  plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-plan"

  staging_record_role_arn            = "arn:aws:iam::222222222222:role/zuz-deploy-record"
  staging_deploy_assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]

  # The runs below check the strict shape (after T-0090's cut-over); "before_the_cutover_*" checks the module's default, false.
  staging_deploy_cutover = true

  # T-0087: the release record parameters, one per release tag.
  release_record_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*"

  # T-0078: the prod pipeline's deploy build and starter roles, in prod's account (T-0084's default names). The runs below check the
  # prod trust after the cut-over; "before_the_prod_pipeline_cutover_*" checks the module's default, false.
  prod_pipeline_cutover          = true
  prod_pipeline_deploy_role_arn  = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"
  prod_pipeline_starter_role_arn = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-start"
}

# ---- the prod role trusts no GitHub subject (T-0074, T-0078) ---------------------------------------------------------
# A small evaluator of the prod trust document: a web-identity token with subject `s` from the GitHub provider can assume the role
# when some Allow statement names that provider (or any principal), allows AssumeRoleWithWebIdentity (or sts:* / *) and whose subject
# conditions all accept `s` (StringEquals exact, StringLike as an anchored regex; a statement without a subject condition accepts every
# subject). Any Deny is ignored, so it is stricter than IAM. Any probe accepted fails the run, the default-shape environment:prod first
# among them. "the_prod_trust_evaluators_catch_broken_trusts" below feeds the same evaluator broken documents, which it must refuse.

run "no_github_oidc_subject_can_assume_the_prod_role" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue([
      for s in [
        # GitHub's default shape (template unset or reset with use_default=true), the subject the prod role trusted before T-0074.
        "repo:acme@7/club@9:environment:prod",
        "repo:acme@7/club@9:ref:refs/heads/main",
        "repo:acme@7/club@9:pull_request",
        "repo:acme@7/club@9:environment:staging",
        # The customised (inferred) shape: prod-environment jobs from main, another branch and a pull request, and every non-prod one.
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
        "repo:acme@7/club@9:environment:prod:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : !anytrue([
          for st in data.aws_iam_policy_document.trust_prod.statement : (
            (st.effect == null || st.effect == "Allow") &&
            length(setintersection(toset(st.actions), toset(["sts:AssumeRoleWithWebIdentity", "sts:*", "*"]))) > 0 &&
            anytrue([
              for p in try(tolist(st.principals), []) : p.type == "*" || contains(p.identifiers, "*") || (p.type == "Federated" && (contains(p.identifiers, "*") || contains(p.identifiers, "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com")))
            ]) &&
            alltrue([
              for c in try(tolist(st.condition), []) : c.test == "StringEquals" ? contains(c.values, s) : (
                c.test == "StringLike" ? anytrue([for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", s))]) : true
              ) if c.variable == "token.actions.githubusercontent.com:sub"
            ])
          )
      ])
    ])
    error_message = "a GitHub OIDC subject (the default-shape environment:prod included) can assume the prod role"
  }

  # Stated directly as well (T-0078): exactly one statement, an Allow of sts:AssumeRole for exactly one AWS principal, the prod
  # pipeline's deploy build role, with no condition; no Federated principal and no AssumeRoleWithWebIdentity anywhere.
  assert {
    condition = length(data.aws_iam_policy_document.trust_prod.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_prod.statement :
      st.effect == "Allow" && toset(st.actions) == toset(["sts:AssumeRole"]) && try(length(st.condition), 0) == 0 &&
      length(try(tolist(st.principals), [])) == 1 &&
      alltrue([for p in try(tolist(st.principals), []) : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"])])
    ])
    error_message = "the prod trust is one Allow of sts:AssumeRole for the prod pipeline's deploy build role alone, with no condition"
  }

  assert {
    condition = !anytrue(flatten([
      for st in data.aws_iam_policy_document.trust_prod.statement : concat(
        [for p in try(tolist(st.principals), []) : p.type != "AWS"],
        [contains(st.actions, "sts:AssumeRoleWithWebIdentity")]
      )
    ]))
    error_message = "the prod trust names a Federated (or service, or *) principal or AssumeRoleWithWebIdentity"
  }

  assert {
    condition     = aws_iam_role.ci.name != aws_iam_role.ci_prod.name && aws_iam_role.ci_prod.name == "zuz-github-ci-prod"
    error_message = "prod has its own role"
  }
}

# ---- subject shape (T-0074) ------------------------------------------------------------------------------------------

run "the_non_prod_role_trusts_named_workflows_on_main_staging_and_pull_requests" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
      "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
    ])
    error_message = "the exact subjects are deploy.yml (verify) on main and deploy-web.yml on staging from main and preview.yml on a merged pull request (T-1531), and nothing else (deploy.yml on staging has its own role, T-0076; release.yml has its own role, T-0086)"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringLike"]
      ])) == toset([
      "repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/*/merge",
    ])
    error_message = "the only pattern is preview.yml on a pull request, the PR number its only wildcard"
  }

  # Conditions in one statement are ANDed: the exact subjects and the pattern live in separate statements, each with its own audience.
  assert {
    condition = length(data.aws_iam_policy_document.trust.statement) == 2 && alltrue([
      for st in data.aws_iam_policy_document.trust.statement :
      toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length([for c in st.condition : c if c.variable == "token.actions.githubusercontent.com:sub"]) == 1 &&
      toset(one([for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud" && c.test == "StringEquals"])) == toset(["sts.amazonaws.com"])
    ])
    error_message = "two statements, each web-identity only, with one subject condition and the STS audience"
  }

  # StringLike is used only where the PR number forces it, and every wildcard sits in a refs/pull/*/merge.
  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [
        for c in st.condition : [
          for v in c.values : c.test == "StringLike" ? replace(v, "refs/pull/*/merge", "") == replace(replace(v, "refs/pull/*/merge", ""), "/[*?]/", "") : !can(regex("[*?]", v))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "no wildcard but the pull request number"
  }
}

run "no_non_prod_or_plan_subject_matches_a_prod_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Every subject of the non-prod and plan roles, as an anchored regex (StringLike: * any run, `:` included, ? one character), against
  # every subject a prod job could carry: the default shape (a template reset brings it back), and the customised shape of a prod-environment job of either deploy
  # workflow from main, another branch or a pull request.
  assert {
    condition = alltrue(flatten([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement) : [
          for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
        ]) : [
        for p in [
          "repo:acme@7/club@9:environment:prod",
          "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
          "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
          "repo:acme@7/club@9:environment:prod:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
          "repo:acme@7/club@9:environment:prod:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
      ]
    ]))
    error_message = "a non-prod or plan subject matches a prod subject"
  }

  # StringLike's `*` matches ANY characters, `:` included: the preview pattern accepts a subject whose PR-number slot carries extra
  # `:`-separated fields. Safe only because GitHub sets `ref` and encodes a `:` inside a claim value as %3A (docs/setup/release.md).
  assert {
    condition = anytrue([
      for v in flatten([for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.test == "StringLike"]]) :
      can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:pull_request:ref:refs/pull/1:environment:prod/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/1/merge"))
    ])
    error_message = "the evaluator no longer models StringLike's `*` as crossing `:` (it must, to stay faithful to IAM)"
  }
}

run "the_patterns_refuse_another_workflow_branch_or_environment" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Subjects GitHub would issue under the customised template to jobs that must get no role here: another workflow on a pull request,
  # the plan workflow (its own role), a workflow on another branch, a job that declares staging from another branch, a pull request job
  # that declares staging, a recreated environment's job from another workflow.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/evil",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
        "repo:acme@7/club@9:environment:staging:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/heads/main",
        # T-0076: the staging deploy itself, which runs as zuz-github-staging-deploy.
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        # T-0086: the release itself, which runs as zuz-github-release.
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:other@8/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:other/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : alltrue(flatten([
          for st in data.aws_iam_policy_document.trust.statement : [
            for c in st.condition : [
              for v in c.values : !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the non-prod role trusts a subject from another workflow, branch, environment or repository"
  }

  # And the ones it must get: deploy.yml's verify job on main, the web deploy on staging from main, and preview on any pull request number.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/pull/1234/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/1234/merge",
        ] : anytrue(flatten([
          for st in data.aws_iam_policy_document.trust.statement : [
            for c in st.condition : [
              for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the non-prod role refuses a subject it must trust"
  }

  # The plan role: terraform-plan.yml on any pull request, nothing else.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:pull_request",
      ] : !can(regex("^${replace(replace(replace(one(one([for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"])), "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
    ]) && can(regex("^${replace(replace(replace(one(one([for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"])), "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:pull_request:ref:refs/pull/42/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/42/merge"))
    error_message = "the plan role trusts terraform-plan.yml on a pull request and nothing else"
  }
}

run "the_non_prod_role_takes_another_workflow_in_the_same_shape" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "preview.yml", context = "pull_request" },
      { workflow = "smoke.yaml", context = "pull_request" },
    ]
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/*/merge",
      "repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/smoke.yaml@refs/pull/*/merge",
      "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
    ])
    error_message = "each entry renders in the customised shape, and only preview.yml also gets the merged-PR subject (T-1531)"
  }
}

run "the_non_prod_role_has_no_path_to_prod" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "AssumeDeployRoles"
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-deploy"])
    error_message = "the non-prod role may assume staging's deploy role only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/preview/pr-*"])
    error_message = "the non-prod role reaches the per-PR previews' state only: not the standing preview's (T-1482), not staging's (T-0076), not prod's"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.ci.statement : s if s.sid == "EcrPreviewPush"]) == 1
    error_message = "previews keep their ECR push on the non-prod role (release images moved to the release role, T-0086)"
  }
}

run "the_prod_role_assumes_prod_and_reads_only_prod_state" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : s.resources if s.sid == "AssumeDeployRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy"])
    error_message = "the prod role assumes prod's deploy role and staging's (the prod gate reads staging's record)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/envs/prod.tfstate"])
    error_message = "the prod role reaches prod's state object only"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.ci_prod.statement : s if s.sid == "EcrPush" || s.sid == "EcrLogin"]) == 0
    error_message = "the prod role pushes no images"
  }
}

run "the_non_prod_role_cannot_be_given_a_prod_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "deploy.yml", context = "environment:prod" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_prod_workflow" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "deploy-prod.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_another_branch" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "deploy.yml", context = "ref:refs/heads/release" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_workflow_path" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "../other/deploy.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_wildcard_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "*.yml", context = "environment:*" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_prod_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/prod.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_two_roles_must_differ" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    prod_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.ci_prod]
}

run "the_non_prod_role_cannot_list_prod_s_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::333333333333:role/zuz-deploy"]
  }

  expect_failures = [var.assumable_role_arns]
}

run "the_staging_domain_cannot_be_the_zone_apex_a_wildcard_or_prod" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_domain = "example.com"
  }

  expect_failures = [var.staging_domain]
}

run "the_staging_domain_cannot_name_prod" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_domain = "prod.example.com"
  }

  expect_failures = [var.staging_domain]
}

run "the_non_prod_role_changes_only_staging_dns_and_state_locks" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "route53:ChangeResourceRecordSetsNormalizedRecordNames"]) if s.sid == "Route53Records"
    ])) == toset(["staging.example.com", "*.staging.example.com"])
    error_message = "the non-prod role may change records only at the staging domain and under it, never prod's names or the apex"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.ci.statement : one(s.condition).test == "ForAllValues:StringLike" if s.sid == "Route53Records"
    ])
    error_message = "the record-name condition is ForAllValues, so every name in a change batch must match"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
    ])) == toset(["tfstate/preview/pr-**"])
    error_message = "the non-prod role locks only the previews' states (the -md5 digest item included), not staging's (T-0076)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["preview/pr-**", "env:/*"])
    error_message = "the non-prod role lists only its own state prefixes"
  }
}

run "the_prod_role_locks_only_prod_state" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
    ])) == toset(["tfstate/envs/prod.tfstate*"])
    error_message = "the prod role locks prod's state only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/prod.tfstate*", "env:/*"])
    error_message = "the prod role lists only prod's state prefix"
  }
}

# The mocked policy documents above all return one static JSON string, which would hide a role wired to the wrong document. Here each
# document gets its own JSON, so swapping the prod and non-prod trust (or permission) documents fails.
run "each_role_carries_its_own_documents" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  override_data {
    target = data.aws_iam_policy_document.trust
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-nonprod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.trust_prod
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-prod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.ci
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-nonprod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.ci_prod
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-prod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.trust_plan
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-plan\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.plan
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-plan\"}"
    }
  }

  assert {
    condition     = aws_iam_role.ci_prod.assume_role_policy == data.aws_iam_policy_document.trust_prod.json && aws_iam_role.ci.assume_role_policy == data.aws_iam_policy_document.trust.json
    error_message = "each role carries its own trust policy"
  }

  assert {
    condition     = aws_iam_role.ci_prod.assume_role_policy != aws_iam_role.ci.assume_role_policy
    error_message = "the two trust policies are different documents"
  }

  assert {
    condition     = aws_iam_role_policy.ci_prod.policy == data.aws_iam_policy_document.ci_prod.json && aws_iam_role_policy.ci.policy == data.aws_iam_policy_document.ci.json
    error_message = "each role carries its own permissions"
  }

  assert {
    condition     = aws_iam_role_policy.ci_prod.policy != aws_iam_role_policy.ci.policy
    error_message = "the two permission documents are different"
  }

  assert {
    condition     = aws_iam_role.plan.assume_role_policy == data.aws_iam_policy_document.trust_plan.json && aws_iam_role_policy.plan.policy == data.aws_iam_policy_document.plan.json
    error_message = "the plan role carries its own trust and permissions (T-0094)"
  }

  override_data {
    target = data.aws_iam_policy_document.trust_staging_deploy
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-staging-deploy\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.staging_deploy
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-staging-deploy\"}"
    }
  }

  assert {
    condition     = aws_iam_role.staging_deploy.assume_role_policy == data.aws_iam_policy_document.trust_staging_deploy.json && aws_iam_role_policy.staging_deploy.policy == data.aws_iam_policy_document.staging_deploy.json
    error_message = "the staging-deploy role carries its own trust and permissions (T-0076)"
  }
  override_data {
    target = data.aws_iam_policy_document.trust_release
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-release\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.release
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-release\"}"
    }
  }

  assert {
    condition     = aws_iam_role.release.assume_role_policy == data.aws_iam_policy_document.trust_release.json && aws_iam_role_policy.release.policy == data.aws_iam_policy_document.release.json
    error_message = "the release role carries its own trust and permissions (T-0086)"
  }

  assert {
    condition     = aws_iam_role.release.assume_role_policy != aws_iam_role.ci.assume_role_policy && aws_iam_role_policy.release.policy != aws_iam_role_policy.ci.policy
    error_message = "the release role's documents are not the non-prod role's"
  }

  override_data {
    target = data.aws_iam_policy_document.trust_handoff
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-handoff\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.handoff
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-handoff\"}"
    }
  }

  assert {
    condition     = aws_iam_role.handoff.assume_role_policy == data.aws_iam_policy_document.trust_handoff.json && aws_iam_role_policy.handoff.policy == data.aws_iam_policy_document.handoff.json
    error_message = "the handoff role carries its own trust and permissions (T-0078)"
  }
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------

run "the_plan_role_trusts_exactly_pull_request" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
    ])) == toset(["repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/*/merge"])
    error_message = "the plan role's subject is terraform-plan.yml on a pull request, in the customised shape (T-0074)"
  }

  assert {
    condition = toset([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : "${c.variable}=${c.test}"
    ]) == toset(["token.actions.githubusercontent.com:aud=StringEquals", "token.actions.githubusercontent.com:sub=StringLike"]) && toset(one(data.aws_iam_policy_document.trust_plan.statement).actions) == toset(["sts:AssumeRoleWithWebIdentity"])
    error_message = "the audience exact, the subject a pattern whose only wildcard is the PR number; web-identity assumption only"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:aud"
    ])) == toset(["sts.amazonaws.com"])
    error_message = "the audience is STS"
  }

  assert {
    condition     = aws_iam_role.plan.name == "zuz-github-plan" && aws_iam_role.plan.name != aws_iam_role.ci.name && aws_iam_role.plan.name != aws_iam_role.ci_prod.name
    error_message = "the plan role is its own role"
  }

  # Adding the plan role widens no other trust: no CI role trusts terraform-plan.yml.
  assert {
    condition = length([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_prod.statement) : [
          for c in try(tolist(st.condition), []) : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
      ]) : v if strcontains(v, "terraform-plan.yml")
    ]) == 0
    error_message = "the CI roles' trusts do not name the plan workflow"
  }
}

run "the_plan_role_reads_staging_state_only_and_assumes_staging_zuz_plan_only" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan.statement : s.actions
      ])) == toset([
      "sts:AssumeRole", "s3:ListBucket", "s3:GetObject", "dynamodb:GetItem", "kms:Decrypt", "route53:GetHostedZone", "route53:ListResourceRecordSets",
    ])
    error_message = "the plan role reads and assumes, nothing else: no PutObject, no DeleteObject, no lock-table write, no Encrypt, no record change"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.plan.statement : length(setintersection(toset(s.actions), toset([
        "s3:PutObject", "s3:DeleteObject", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "kms:Encrypt", "kms:GenerateDataKey", "sts:TagSession", "route53:ChangeResourceRecordSets",
      ]))) == 0
    ])
    error_message = "no write action of any kind"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : s.resources if s.sid == "TerraformStateRead"
    ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the plan role reads staging's state object only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateDigestRead"
    ])) == toset(["tfstate/envs/staging.tfstate-md5"])
    error_message = "the lock table is read for staging's state digest only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "env:/*"])
    error_message = "the plan role lists only staging's state prefix"
  }

  # ForAllValues passes a request with no prefix at all (an empty set), which would list every key in the bucket, prod's too.
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan.statement : [for c in s.condition : c.test if c.variable == "s3:prefix"] if s.sid == "TerraformStateBucket"
    ])) == toset(["StringLike"])
    error_message = "the listing condition is a plain StringLike on s3:prefix, so a request without a prefix is refused"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : s.resources if s.sid == "AssumeStagingPlanRole"
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-plan"])
    error_message = "the plan role may assume staging's zuz-plan only (not zuz-deploy, nothing in prod's account)"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.plan.statement : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : !can(regex("(?i)prod|333333333333|zuz-deploy", r))
      ]
    ]))
    error_message = "no prod resource, no prod account and no deploy role anywhere in the plan role's policy"
  }
}

run "the_plan_role_cannot_take_the_ci_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.plan]
}

run "the_plan_role_cannot_take_the_prod_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_role_name = "zuz-github-ci-prod"
  }

  expect_failures = [aws_iam_role.plan]
}

run "the_plan_role_cannot_assume_a_role_in_prod_s_account" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::333333333333:role/zuz-plan"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_plan_role_cannot_assume_a_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-deploy"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_plan_role_cannot_read_prod_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_state_object_key = "envs/prod.tfstate"
  }

  expect_failures = [var.plan_state_object_key]
}

# ---- the staging-deploy role (T-0076) --------------------------------------------------------------------------------

run "the_staging_deploy_role_trusts_exactly_deploy_yml_on_staging" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition     = aws_iam_role.staging_deploy.name == "zuz-github-staging-deploy" && length(data.aws_iam_policy_document.trust_staging_deploy.statement) == 1
    error_message = "the staging-deploy role is zuz-github-staging-deploy, with one trust statement"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : "${c.variable}=${c.test}"]
      ])) == toset(["token.actions.githubusercontent.com:aud=StringEquals", "token.actions.githubusercontent.com:sub=StringEquals"]) && alltrue([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement :
      toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) && length(st.condition) == 2 &&
      toset(one([for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud"])) == toset(["sts.amazonaws.com"]) &&
      alltrue([for p in st.principals : p.type == "Federated" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"])])
    ])
    error_message = "web identity from the GitHub provider only, the STS audience, and the subject by StringEquals: no StringLike"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
    ])
    error_message = "the staging-deploy role trusts exactly one subject: deploy.yml on environment:staging from main"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
        for c in st.condition : [
          for v in c.values : !strcontains(v, "pull_request") && !strcontains(v, "deploy-web.yml") && !startswith(v, "repo:acme@7/club@9:ref:refs/heads/main") && !can(regex("[*?]", v))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "no pull_request subject, no ref:refs/heads/main (no-environment) subject, no deploy-web.yml and no wildcard"
  }
}

# THE REF PIN. The GitHub environments have no protection rules on this plan, so only the ref keeps a pull request or a branch that
# edits deploy.yml and declares `environment: staging` out of the role.
run "the_staging_deploy_role_is_pinned_to_main" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
        for c in st.condition : [
          for v in c.values : strcontains(v, ":ref:refs/heads/main:") && endswith(v, "deploy.yml@refs/heads/main")
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "the trusted subject contains :ref:refs/heads/main: and ends in deploy.yml@refs/heads/main"
  }

  # Refused: not equal to the trusted value, and matched by no value of the role read as a pattern either.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:environment:staging:ref:refs/pull/1/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/1/merge",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/other:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/other",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        ] : alltrue(flatten([
          for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
            for c in st.condition : [
              for v in c.values : v != p && !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the staging-deploy role trusts deploy.yml on staging from a pull request or another branch, or another workflow on main"
  }
}

# THE HEADLINE. The non-prod role, which every pull-request preview job assumes, no longer trusts deploy.yml on environment:staging, and
# no subject or pattern of the non-prod, plan or prod roles matches the staging-deploy subject.
run "no_other_role_trusts_the_staging_deploy_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = var.staging_deploy_cutover && !anytrue([
      for v in flatten([
        for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ]) : strcontains(v, ":environment:staging:") && strcontains(v, "/deploy.yml@")
    ])
    error_message = "after the cut-over the non-prod role still trusts deploy.yml on environment:staging"
  }

  # Anchored-regex probe (StringLike semantics) of every subject value of the non-prod and plan roles against the staging-deploy subject.
  assert {
    condition = !anytrue([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement) : [
          for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
        ]) : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$",
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main"))
    ])
    error_message = "a subject or pattern of the non-prod or plan role matches deploy.yml on environment:staging"
  }

  # The prod trust, read with the evaluator of the first run (Deny ignored): no Allow admits the staging-deploy subject.
  assert {
    condition = !anytrue([
      for st in data.aws_iam_policy_document.trust_prod.statement : (
        (st.effect == null || st.effect == "Allow") &&
        length(setintersection(toset(st.actions), toset(["sts:AssumeRoleWithWebIdentity", "sts:*", "*"]))) > 0 &&
        anytrue([
          for p in try(tolist(st.principals), []) : p.type == "*" || contains(p.identifiers, "*") || (p.type == "Federated" && (contains(p.identifiers, "*") || contains(p.identifiers, "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com")))
        ]) &&
        alltrue([
          for c in try(tolist(st.condition), []) : c.test == "StringEquals" ? contains(c.values, "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main") : (
            c.test == "StringLike" ? anytrue([for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main"))]) : true
          ) if c.variable == "token.actions.githubusercontent.com:sub"
        ])
      )
    ])
    error_message = "the prod role's trust admits the staging-deploy subject"
  }
}

run "the_staging_deploy_role_assumes_staging_s_deploy_roles_and_writes_staging_state_only" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.actions
      ])) == toset([
      "sts:AssumeRole", "sts:TagSession",
      "s3:ListBucket", "s3:GetBucketVersioning", "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable",
      "kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey",
      "route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone",
      "route53:GetChange",
    ])
    error_message = "the staging-deploy role assumes, keeps staging's state, changes staging's records and waits on its changes, nothing else"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : [for a in s.actions : !startswith(a, "ecr:") && !startswith(a, "inspector2:") && !startswith(a, "ssm:")]
    ]))
    error_message = "no ECR action, no inspector2 and no ssm (the release record /zuz/release/* is read by the verify job as zuz-github-ci)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "AssumeStagingDeployRoles"
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"])
    error_message = "the staging-deploy role assumes staging's zuz-deploy and zuz-deploy-record, nothing else"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the staging-deploy role reaches staging's state object only: no preview/*, no prod"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
      ])) == toset(["tfstate/envs/staging.tfstate*"]) && toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "env:/*"])
    error_message = "the staging-deploy role locks and lists staging's state only, like the non-prod role's statements"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "route53:ChangeResourceRecordSetsNormalizedRecordNames"]) if s.sid == "Route53Records"
      ])) == toset(["staging.example.com", "*.staging.example.com"]) && alltrue([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one(s.condition).test == "ForAllValues:StringLike" if s.sid == "Route53Records"
    ])
    error_message = "record changes only at the staging domain and under it (the non-prod role's condition)"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : !can(regex("(?i)prod|333333333333|preview", r))
      ]
    ]))
    error_message = "no prod resource, no prod account and no preview state anywhere in the staging-deploy role's policy"
  }
}

run "the_record_role_is_assumable_from_the_staging_deploy_role_alone" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement) : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : strcontains(r, "zuz-deploy-record")
      ]
    ]))
    error_message = "staging's zuz-deploy-record appears in a statement of the non-prod, prod or plan role"
  }
}

run "the_non_prod_role_cannot_be_given_the_staging_deploy_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "deploy.yml", context = "environment:staging" },
      { workflow = "preview.yml", context = "pull_request" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_a_pattern_over_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/*"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_assume_the_record_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]
  }

  expect_failures = [var.assumable_role_arns]
}

run "the_plan_role_cannot_assume_the_record_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-deploy-record"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_staging_deploy_role_cannot_assume_prod_s_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy-record", "arn:aws:iam::333333333333:role/zuz-deploy"]
  }

  expect_failures = [var.staging_deploy_assumable_role_arns]
}

run "the_staging_deploy_role_cannot_take_the_ci_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

run "the_staging_deploy_role_cannot_take_the_prod_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-ci-prod"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

run "the_staging_deploy_role_cannot_take_the_plan_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-plan"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

# TRANSITIONAL (T-0076 review). The module's default, staging_deploy_cutover = false (null takes the default: the variable is not
# nullable): the non-prod role keeps exactly its pre-T-0076 trust of deploy.yml on environment:staging and its access to staging's
# state, so applying envs/shared before T-0090 breaks no staging deploy. The staging-deploy role is already in its final shape, and
# the record role stays out of every other role.
run "before_the_cutover_the_non_prod_role_keeps_the_staging_deploy" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_cutover = null
  }

  assert {
    condition     = var.staging_deploy_cutover == false
    error_message = "the cut-over is off by default (T-0090 turns it on)"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
      "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
    ])
    error_message = "before the cut-over the non-prod role's exact subjects are T-0074's, deploy.yml on staging included plus the merged-PR preview subject (T-1531) (release.yml moved to the release role, T-0086)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "TerraformStateObjects"
      ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate", "arn:aws:s3:::tfstate/preview/pr-*"]) && toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
      ])) == toset(["tfstate/envs/staging.tfstate*", "tfstate/preview/pr-**"]) && toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "preview/pr-**", "env:/*"])
    error_message = "before the cut-over the non-prod role keeps staging's state object, lock items and listing"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
    ]) && toset(one([for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "TerraformStateObjects"])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the staging-deploy role has its final trust and state before the cut-over too"
  }

  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement) : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : strcontains(r, "zuz-deploy-record")
      ]
    ]))
    error_message = "staging's zuz-deploy-record is in no other role's statement before the cut-over either"
  }
}

run "the_non_prod_role_cannot_be_given_a_key_whose_prefix_reaches_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging.tfstat"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_the_staging_key_stem" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_the_envs_prefix" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_staging_deploy_role_cannot_be_given_another_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_state_object_keys = ["envs/shared.tfstate"]
  }

  expect_failures = [var.staging_deploy_state_object_keys]
}

run "the_staging_deploy_role_cannot_be_given_a_second_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_state_object_keys = ["envs/staging.tfstate", "preview/*"]
  }

  expect_failures = [var.staging_deploy_state_object_keys]
}

run "the_staging_deploy_role_cannot_assume_a_role_in_another_account" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_assumable_role_arns = ["arn:aws:iam::555555555555:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]
  }

  expect_failures = [var.staging_deploy_assumable_role_arns]
}

# ---- the release role (T-0086) ---------------------------------------------------------------------------------------
# release.yml on main runs as zuz-github-release, the only role that may push to the release repositories (zuz/*). The non-prod role,
# which every pull-request preview job assumes, pushes only the preview repositories (zuz-preview/*) and only reads the release ones,
# so a pull request can no longer push an image under the tag of a main commit not yet released. No role in the module may change a
# repository's policy, lifecycle or mutability, or delete one: that would let it weaken the repositories' push Deny (T-0075).

run "the_release_role_trusts_exactly_release_yml_on_main" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length(data.aws_iam_policy_document.trust_release.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_release.statement :
      (st.effect == null || st.effect == "Allow") && toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length(tolist(st.principals)) == 1 && alltrue([
        for p in st.principals : p.type == "Federated" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"])
      ])
    ])
    error_message = "one Allow of sts:AssumeRoleWithWebIdentity to the GitHub provider alone"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_release.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
    ])
    error_message = "the release role trusts exactly one subject: release.yml on main (format(local.main_subject_format, \"release.yml\"))"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_release.statement : [
        for c in st.condition : c.test == "StringEquals" && alltrue([for v in c.values : !can(regex("[*?]|pull_request|environment:", v))])
      ]
    ]))
    error_message = "every condition is StringEquals: no StringLike, no wildcard, no pull_request and no environment: subject"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_release.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud" && c.test == "StringEquals"]
    ])) == toset(["sts.amazonaws.com"])
    error_message = "the STS audience is checked"
  }

  assert {
    condition     = aws_iam_role.release.name == "zuz-github-release"
    error_message = "the release role is zuz-github-release by default"
  }
}

run "the_release_role_refuses_every_other_job" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # A pull request's release.yml, release.yml on another branch (and one claiming main's workflow ref from another branch), release.yml
  # on an environment, another workflow on main, another repository's release.yml, and GitHub's default-shape subjects.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/evil",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:other@8/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:other/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main",
        "repo:acme@7/club@9:pull_request",
        ] : !anytrue(flatten([
          for st in data.aws_iam_policy_document.trust_release.statement : [
            for c in st.condition : contains(c.values, p) if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the release role trusts a job other than release.yml on main"
  }

  # And no other role trusts the release subject (the non-prod role's exact subjects and patterns, the plan role's pattern, the
  # staging-deploy role's subject): IAM's StringLike evaluated as an anchored regex, as above.
  assert {
    condition = !anytrue(flatten([
      for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement, data.aws_iam_policy_document.trust_staging_deploy.statement) : [
        for c in st.condition : [
          for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main"))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "another role trusts release.yml on main: only the release role may"
  }
}

run "the_release_role_pushes_release_images_and_nothing_else" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # The four push actions on exactly the release repositories.
  assert {
    condition = alltrue([
      for a in ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"] :
      toset(flatten([for s in data.aws_iam_policy_document.release.statement : tolist(s.resources) if contains(s.actions, a)])) == toset([
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api",
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker",
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate",
      ])
    ])
    error_message = "the release role's push actions are on exactly var.release_repository_arns"
  }

  # Everything it may do: push, read back what it pushed (release.yml's tag check, digest, SBOM pull, referrer lookup and scan wait),
  # log in, the scan gate's Inspector findings and coverage (the scan wait's DescribeImageScanFindings reaches Inspector as this role,
  # T-1539) and the registry's scan type, and get or create the release record (T-0087). Nothing else.
  assert {
    condition = toset(flatten([for s in data.aws_iam_policy_document.release.statement : s.actions if s.effect == null || s.effect == "Allow"])) == toset([
      "ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload",
      "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:DescribeImageScanFindings", "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer", "ecr:ListImages",
      "ecr:GetAuthorizationToken", "inspector2:ListCoverage", "inspector2:ListFindings", "ecr:GetRegistryScanningConfiguration",
      "ssm:GetParameter", "ssm:PutParameter",
    ])
    error_message = "the release role pushes, reads back, logs in, reads the scan wait's and the scan gate's inputs (Inspector coverage and findings) and gets or creates the release record, nothing else"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.release.statement : [
        for a in s.actions : !startswith(a, "sts:") && !startswith(a, "s3:") && !startswith(a, "dynamodb:") && !startswith(a, "route53:") && !startswith(a, "kms:") && !startswith(a, "iam:") && (!startswith(a, "ssm:") || contains(["ssm:GetParameter", "ssm:PutParameter"], a))
      ]
    ]))
    error_message = "no sts:AssumeRole, no S3, no DynamoDB, no Route 53, no KMS (no state, no DNS, no other role), and no SSM action but the record's get and put"
  }

  # Read actions only on the release repositories, never on a preview repository; SSM only on the release record.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.release.statement :
      toset(s.resources) == toset([
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api",
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker",
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate",
      ]) || toset(s.resources) == toset(["*"]) || (toset(s.resources) == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*"]) && alltrue([for a in s.actions : startswith(a, "ssm:")]))
    ]) && !anytrue(flatten([for s in data.aws_iam_policy_document.release.statement : [for r in s.resources : strcontains(r, "zuz-preview/")]]))
    error_message = "every release role statement is on the release repositories (or an account-scoped action on *, or SSM on the release record); none names a preview repository"
  }

  assert {
    condition     = aws_iam_role.release.assume_role_policy == data.aws_iam_policy_document.trust_release.json && aws_iam_role_policy.release.policy == data.aws_iam_policy_document.release.json && aws_iam_role_policy.release.role == aws_iam_role.release.id
    error_message = "the release role carries its own trust and permissions"
  }
}

# T-1539: with ENHANCED scanning ECR answers DescribeImageScanFindings from Amazon Inspector and makes that call as the caller's principal
# (forward access sessions), so the release role's own identity policy needs both Inspector List actions. Run 49249211537 failed at the
# scan wait with "not authorized to perform: inspector2:ListCoverage".
run "the_release_role_reads_inspector_findings_and_coverage_and_no_more" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.release.statement : s if anytrue([for a in s.actions : startswith(a, "inspector2:")])]) == 1
    error_message = "exactly one release role statement holds an inspector2 action"
  }

  assert {
    condition     = toset(flatten([for s in data.aws_iam_policy_document.release.statement : [for a in s.actions : a if startswith(a, "inspector2:")]])) == toset(["inspector2:ListCoverage", "inspector2:ListFindings"])
    error_message = "the release role's inspector2 actions are exactly ListCoverage (ECR's scan wait, via forward access sessions) and ListFindings (that and the gate's list-findings)"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.release.statement :
      (s.effect == null || s.effect == "Allow") && toset(s.resources) == toset(["*"]) && length(s.condition) == 0
      if anytrue([for a in s.actions : startswith(a, "inspector2:")])
    ])
    error_message = "the Inspector statement is an Allow on exactly * with no condition block, like its sibling statements (List actions have no resource type)"
  }
}

run "no_other_role_has_an_inspector_action" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = !anytrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement,
        data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement,
        data.aws_iam_policy_document.handoff.statement, data.aws_iam_policy_document.preview_app.statement
      ) : [for a in s.actions : startswith(a, "inspector2:")]
    ]))
    error_message = "no role but the release role has an inspector2 action (ListCoverage and ListFindings are the release role's alone)"
  }
}

# THE HEADLINE: no other role can push a release image.
run "no_other_role_can_push_a_release_image" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # No statement of the non-prod, prod, plan or staging-deploy role allows a push action (or ecr:* or *) on a release repository ARN or
  # on a wildcard resource.
  assert {
    condition = !anytrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement,
        data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement,
        ) : [
        for r in(s.resources == null ? [] : tolist(s.resources)) :
        length(setintersection(toset(s.actions), toset(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:*", "*"]))) > 0 &&
        (contains(["arn:aws:ecr:us-east-1:111111111111:repository/zuz/api", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate"], r) || strcontains(r, "*"))
      ] if(s.effect == null || s.effect == "Allow")
    ]))
    error_message = "a role other than the release role can push to a release repository"
  }

  # The non-prod role pushes to exactly the preview repositories.
  assert {
    condition = alltrue([
      for a in ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"] :
      toset(flatten([for s in data.aws_iam_policy_document.ci.statement : tolist(s.resources) if contains(s.actions, a)])) == toset([
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/api",
        "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/worker",
      ])
    ])
    error_message = "the non-prod role's push actions are on exactly var.preview_repository_arns"
  }

  # On the release repositories it keeps read only, for deploy.yml's verify job.
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.ci.statement : s.actions
      if length(setintersection(toset(s.resources), toset(["arn:aws:ecr:us-east-1:111111111111:repository/zuz/api", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate"]))) > 0
      ])) == toset([
      "ecr:BatchGetImage", "ecr:DescribeImages", "ecr:DescribeRepositories", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability", "ecr:ListImages",
      ]) && toset(one([for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "EcrReleaseRead"])) == toset([
      "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/worker", "arn:aws:ecr:us-east-1:111111111111:repository/zuz/migrate",
    ])
    error_message = "on the release repositories the non-prod role reads (BatchGetImage, DescribeImages, DescribeRepositories, GetDownloadUrlForLayer, BatchCheckLayerAvailability, ListImages) and nothing more"
  }

  # The scan gate's account-wide reads moved to the release role: only the release gate uses them.
  assert {
    condition = !anytrue(flatten([
      for s in data.aws_iam_policy_document.ci.statement : [for a in s.actions : contains(["inspector2:ListFindings", "ecr:GetRegistryScanningConfiguration", "ecr:DescribeImageScanFindings"], a)]
    ]))
    error_message = "the non-prod role no longer reads Inspector findings, scan findings or the registry's scan type"
  }

  # The prod, plan and staging-deploy roles have no ECR action at all.
  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement) :
      [for a in s.actions : startswith(a, "ecr:") || a == "*"]
    ]))
    error_message = "the prod, plan and staging-deploy roles have no ECR action"
  }
}

run "no_role_can_change_a_repository" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # None of the five roles (the release role included: it needs to push, never to change a repository) holds an action that could
  # weaken or remove a repository's Deny (T-0075) or its retention, or a registry-level action a repository policy cannot cover
  # (replication, pull-through cache, the registry policy), nor ecr:* or *.
  assert {
    condition = !anytrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement,
        data.aws_iam_policy_document.staging_deploy.statement, data.aws_iam_policy_document.release.statement,
        ) : [
        for a in s.actions : contains([
          "ecr:SetRepositoryPolicy", "ecr:DeleteRepositoryPolicy", "ecr:DeleteRepository", "ecr:PutLifecyclePolicy", "ecr:DeleteLifecyclePolicy",
          "ecr:PutImageTagMutability", "ecr:PutImageScanningConfiguration", "ecr:BatchDeleteImage", "ecr:CreateRepository",
          "ecr:PutReplicationConfiguration", "ecr:CreatePullThroughCacheRule", "ecr:DeletePullThroughCacheRule", "ecr:UpdatePullThroughCacheRule",
          "ecr:PutRegistryPolicy", "ecr:DeleteRegistryPolicy", "ecr:PutRegistryScanningConfiguration", "ecr:*", "*",
        ], a) || can(regex("[*?]", trimprefix(a, "ecr:")))
      ]
    ]))
    error_message = "a role holds a repository-admin, image-delete or registry-level ECR action, or a wildcard action"
  }

  # On an ECR statement, a `*` resource only for the two account-scoped actions; no not_actions / not_resources anywhere.
  assert {
    condition = alltrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement,
        data.aws_iam_policy_document.staging_deploy.statement, data.aws_iam_policy_document.release.statement,
        ) : [
        try(length(s.not_actions), 0) == 0 && try(length(s.not_resources), 0) == 0 && (
          !anytrue([for a in s.actions : startswith(a, "ecr:")]) ||
          !anytrue([for r in(s.resources == null ? [] : tolist(s.resources)) : strcontains(r, "*")]) ||
          length(setsubtract(toset(s.actions), toset(["ecr:GetAuthorizationToken", "ecr:GetRegistryScanningConfiguration"]))) == 0
        )
      ]
    ]))
    error_message = "an ECR statement other than GetAuthorizationToken or GetRegistryScanningConfiguration has a wildcard resource"
  }

  # Each role's name starts with zuz-, so envs/shared's repository Deny on role/zuz-* covers it.
  assert {
    condition = alltrue([
      for n in [aws_iam_role.ci.name, aws_iam_role.ci_prod.name, aws_iam_role.plan.name, aws_iam_role.staging_deploy.name, aws_iam_role.release.name] :
      startswith(n, "zuz-")
    ]) && length(distinct([aws_iam_role.ci.name, aws_iam_role.ci_prod.name, aws_iam_role.plan.name, aws_iam_role.staging_deploy.name, aws_iam_role.release.name])) == 5
    error_message = "the five CI roles have distinct names, each starting with zuz-"
  }
}

run "the_non_prod_role_cannot_be_given_release_yml" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "release.yml", context = "ref:refs/heads/main" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_release_yml_on_a_pull_request" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "release.yml", context = "pull_request" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_release_role_cannot_take_the_ci_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.release]
}

run "the_release_role_cannot_take_the_prod_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_role_name = "zuz-github-ci-prod"
  }

  expect_failures = [aws_iam_role.release]
}

run "the_release_role_cannot_take_the_plan_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_role_name = "zuz-github-plan"
  }

  expect_failures = [aws_iam_role.release]
}

run "the_release_role_cannot_take_the_staging_deploy_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_role_name = "zuz-github-staging-deploy"
  }

  expect_failures = [aws_iam_role.release]
}

run "the_release_role_must_be_named_zuz" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_role_name = "github-release"
  }

  expect_failures = [aws_iam_role.release]
}

run "a_repository_cannot_be_both_release_and_preview" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_repository_arns = [
      "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/api",
      "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api",
    ]
  }

  expect_failures = [var.preview_repository_arns]
}

run "a_repository_arn_cannot_be_a_wildcard" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_repository_arns = ["arn:aws:ecr:us-east-1:111111111111:repository/*"]
  }

  expect_failures = [var.preview_repository_arns]
}

run "the_release_repositories_cannot_be_a_wildcard" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_repository_arns = ["arn:aws:ecr:us-east-1:111111111111:repository/zuz/*"]
  }

  expect_failures = [var.release_repository_arns]
}

# envs/shared wires the roles into the repositories (T-0086). The member accounts are applied alone first (against the mocks), so
# their ids are known to the plan, as a real organization's are after its first apply.
# ---- the release record (T-0087) -------------------------------------------------------------------------------------
# /zuz/release/images/<tag>: the five digests of a release, written once by release.yml's record job. Only the release role may write
# it; the non-prod role (deploy.yml) and the prod role read it; the plan and staging-deploy roles have nothing on it. SSM parameters in
# club-shared have no resource policy in play (Standard tier) and no SCP binds the management account, so these identity policies are
# the whole control short of an account administrator (docs/setup/release.md).

run "the_release_record_is_written_by_the_release_role_alone" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # The release role: GetParameter and PutParameter on exactly the record ARN, and on nothing else.
  assert {
    condition = alltrue([
      for a in ["ssm:GetParameter", "ssm:PutParameter"] :
      toset(flatten([for s in data.aws_iam_policy_document.release.statement : tolist(s.resources) if contains(s.actions, a) && (s.effect == null || s.effect == "Allow")])) == toset([
        "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*",
      ])
    ])
    error_message = "the release role gets and puts exactly var.release_record_parameter_arn"
  }

  # ... and is denied an overwrite of it (create, never overwrite), on the same ARN.
  assert {
    condition = length([
      for s in data.aws_iam_policy_document.release.statement : s
      if s.effect == "Deny" && toset(s.actions) == toset(["ssm:PutParameter"]) &&
      toset(s.resources) == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*"]) &&
      length([for c in s.condition : c if c.test == "StringEquals" && c.variable == "ssm:Overwrite" && toset(c.values) == toset(["true"])]) == 1
    ]) == 1
    error_message = "the release role is denied PutParameter with Overwrite=true on the release record"
  }

  # The non-prod and prod roles read it, and only that SSM action on it.
  assert {
    condition = alltrue([
      for doc in [data.aws_iam_policy_document.ci, data.aws_iam_policy_document.ci_prod] :
      toset(flatten([for s in doc.statement : s.actions if contains(tolist(s.resources), "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*")])) == toset(["ssm:GetParameter"])
    ])
    error_message = "the non-prod and prod roles may only GetParameter on the release record"
  }

  # No role but the release role may change a record: no write, delete, label or tag action on any SSM resource, and no ssm:* anywhere.
  assert {
    condition = !anytrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement,
        data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement,
        ) : [
        for a in s.actions : contains([
          "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
          "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
        ], a)
      ] if s.effect == null || s.effect == "Allow"
    ]))
    error_message = "a role other than the release role holds an SSM write, delete, label, tag or policy action"
  }

  # The release role itself: nothing on the record beyond get and put (no delete, label, tag or policy).
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.release.statement : [for a in s.actions : a if startswith(a, "ssm:")] if s.effect == null || s.effect == "Allow"
    ])) == toset(["ssm:GetParameter", "ssm:PutParameter"])
    error_message = "the release role's only SSM actions are GetParameter and PutParameter"
  }

  # The plan and staging-deploy roles have nothing on it.
  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement) :
      [for r in(s.resources == null ? [] : tolist(s.resources)) : strcontains(r, ":parameter/zuz/release/")]
    ])) && !anytrue(flatten([for s in concat(data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement) : [for a in s.actions : startswith(a, "ssm:")]]))
    error_message = "the plan and staging-deploy roles have no SSM action and nothing on the release record"
  }

  # No role has an ssm:* (or *) action, nor any SSM action on a wildcard resource beyond the record's own path.
  assert {
    condition = !anytrue(flatten([
      for s in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement,
        data.aws_iam_policy_document.staging_deploy.statement, data.aws_iam_policy_document.release.statement,
        ) : [
        for a in s.actions : a == "*" || (startswith(a, "ssm:") && (can(regex("[*?]", a)) || anytrue([
          for r in(s.resources == null ? [] : tolist(s.resources)) : r != "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/release/images/*"
        ])))
      ]
    ]))
    error_message = "a role has ssm:* or *, or an SSM action on a resource other than the release record"
  }
}

run "the_release_record_arn_must_be_the_release_images_path" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_record_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/*"
  }

  expect_failures = [var.release_record_parameter_arn]
}

run "the_release_record_arn_cannot_reach_the_staging_record" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_record_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/staging/deployed-*"
  }

  expect_failures = [var.release_record_parameter_arn]
}

run "the_release_record_arn_names_one_account" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_record_parameter_arn = "arn:aws:ssm:us-east-1:*:parameter/zuz/release/images/*"
  }

  expect_failures = [var.release_record_parameter_arn]
}

run "shared_member_accounts_for_the_ecr_wiring" {
  command = apply

  module {
    source = "./envs/shared"
  }

  variables {
    shared_account_id    = "111111111111"
    dmarc_report_address = "dmarc@zuz.test"
    root_domain          = "zuz.test"
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id = "333333333333"
    pager_endpoint  = "https://pager.example.test/events"
  }

  plan_options {
    target = [aws_organizations_account.member]
  }
}

# T-0078: the first apply of envs/shared is with prod_pipeline_cutover at its default, false. The plan writes T-0074's closed prod trust
# (club-shared's root Allow plus the Deny of every principal) and names no zuz-prod-pipeline role, so it cannot fail on a principal that
# does not exist yet; the handoff role is planned all the same, so envs/prod-pipeline's starter can trust it afterwards.
run "shared_first_apply_keeps_the_prod_trust_closed_and_names_no_pipeline_role" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    region                = "il-central-1"
    allowed_regions       = ["il-central-1", "eu-west-1"] # T-1319: the ECR replica region too. T-1306: region must be an allowed region
    locked_vault_region   = "il-central-1"                # T-1317: must be allowed too
    shared_account_id     = "111111111111"
    dmarc_report_address  = "dmarc@zuz.test"
    root_domain           = "zuz.test"
    prod_pipeline_cutover = false
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id = "333333333333"
    pager_endpoint  = "https://pager.example.test/events"
  }

  assert {
    condition = length(module.oidc.prod_trust_statements) == 2 && alltrue([
      for st in module.oidc.prod_trust_statements : st.effect == "Deny" ? (
        length(st.principals) == 1 && alltrue([for p in st.principals : p.type == "AWS" && toset(p.identifiers) == toset(["*"])]) &&
        length(setsubtract(toset(["sts:AssumeRole", "sts:AssumeRoleWithSAML", "sts:AssumeRoleWithWebIdentity", "sts:SetSourceIdentity", "sts:TagSession"]), toset(st.actions))) == 0
        ) : (
        st.effect == "Allow" && toset(st.actions) == toset(["sts:AssumeRole"]) && length(st.principals) == 1 &&
        alltrue([for p in st.principals : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::444444444444:root"])])
      )
    ]) && length([for st in module.oidc.prod_trust_statements : st if st.effect == "Deny"]) == 1
    error_message = "with prod_pipeline_cutover false, envs/shared plans T-0074's closed prod trust: the root's Allow plus a Deny of every principal"
  }

  assert {
    condition     = !strcontains(jsonencode(module.oidc.prod_trust_statements), "zuz-prod-pipeline")
    error_message = "with prod_pipeline_cutover false, the prod trust names no zuz-prod-pipeline role (IAM would refuse it before envs/prod-pipeline exists)"
  }

  assert {
    condition     = module.oidc.handoff_role_name == "zuz-github-prod-handoff"
    error_message = "the handoff role is planned by the first apply, before the cut-over"
  }
}

run "shared_names_the_release_role_and_the_non_prod_role_as_the_only_pushers" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    region               = "il-central-1"
    allowed_regions      = ["il-central-1", "eu-west-1"] # T-1319: the ECR replica region too. T-1306: region must be an allowed region
    locked_vault_region  = "il-central-1"                # T-1317: must be allowed too
    shared_account_id    = "111111111111"
    dmarc_report_address = "dmarc@zuz.test"
    root_domain          = "zuz.test"
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id = "333333333333"
    pager_endpoint  = "https://pager.example.test/events"
  }

  # The pushers module.ecr admits, composed from club-shared's id and the names module.oidc is given.
  assert {
    condition     = local.release_role_arn == "arn:aws:iam::111111111111:role/zuz-github-release" && local.ci_role_arn == "arn:aws:iam::111111111111:role/zuz-github-ci"
    error_message = "the release pusher is club-shared's zuz-github-release and the preview pusher club-shared's zuz-github-ci"
  }

  assert {
    condition     = local.release_role_name == "zuz-github-release" && local.ci_role_name == "zuz-github-ci"
    error_message = "module.oidc is given the same role names the pusher ARNs are composed from"
  }

  # T-0078: the prod pipeline's deploy build and starter roles, composed from prod's account id as deploy_role_arns["prod"] is.
  assert {
    condition = (
      local.prod_pipeline_deploy_role_arn == "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy" &&
      local.prod_pipeline_starter_role_arn == "arn:aws:iam::333333333333:role/zuz-prod-pipeline-start" &&
      split(":", local.deploy_role_arns["prod"])[4] == "333333333333"
    )
    error_message = "the prod CI role's trusted principal and the handoff role's starter are prod's zuz-prod-pipeline-deploy and -start"
  }

  # T-1482: the standing preview's own role is a second preview pusher, composed like the others; the release role is none.
  assert {
    condition = (
      local.preview_app_role_name == "zuz-github-preview-app" &&
      local.preview_app_role_arn == "arn:aws:iam::111111111111:role/zuz-github-preview-app" &&
      toset(local.preview_pusher_role_arns) == toset(["arn:aws:iam::111111111111:role/zuz-github-ci"]) &&
      toset(local.standing_pusher_role_arns) == toset(["arn:aws:iam::111111111111:role/zuz-github-preview-app"]) &&
      !contains(concat(local.preview_pusher_role_arns, local.standing_pusher_role_arns), local.release_role_arn)
    )
    error_message = "the preview repositories' push Deny excepts zuz-github-ci alone, the standing repositories' zuz-github-preview-app alone (T-1534), and neither a release role"
  }

  # The admin Deny's pattern covers every zuz-* role in club-shared, and each pusher falls under it.
  assert {
    condition = local.denied_admin_principal_pattern == "arn:aws:iam::111111111111:role/zuz-*" && alltrue([
      for a in [local.release_role_arn, local.ci_role_arn, local.preview_app_role_arn] : startswith(a, trimsuffix(local.denied_admin_principal_pattern, "*"))
    ])
    error_message = "denied_admin_principal_pattern is club-shared's role/zuz-*, and both pushers match it"
  }

  # Release images: staging's and prod's ECS task execution roles and the prod pipeline's verify build. Preview images: the preview
  # stacks' execution roles, in staging only.
  assert {
    condition = toset(local.release_pull_principal_patterns) == toset([
      "arn:aws:iam::222222222222:role/zuz-staging-*-execution",
      "arn:aws:iam::333333333333:role/zuz-prod-*-execution",
      "arn:aws:iam::333333333333:role/zuz-prod-pipeline-verify",
    ])
    error_message = "release images are pulled by staging's and prod's execution roles and the prod pipeline's verify build alone"
  }

  assert {
    condition     = toset(local.preview_pull_principal_patterns) == toset(["arn:aws:iam::222222222222:role/zuz-preview-*-execution"]) && !anytrue([for p in local.preview_pull_principal_patterns : strcontains(p, "333333333333")])
    error_message = "preview images are pulled by the preview stacks' execution roles in staging alone, never by a prod role"
  }

  assert {
    condition     = toset(var.ecr_repositories) == toset(["api", "worker", "admin", "console", "migrate", "postgres-tool"]) && toset(var.preview_ecr_repositories) == toset(["api", "worker", "admin"])
    error_message = "five release image repositories plus the mirrored postgres tool image (T-1546), and the three preview.yml builds"
  }
  # T-0087: the release record's ARN is composed from this root's region and club-shared's id, and passed to module.oidc.
  assert {
    condition     = local.release_record_parameter_arn == "arn:aws:ssm:il-central-1:111111111111:parameter/zuz/release/images/*"
    error_message = "the release record ARN is arn:<partition>:ssm:<var.region>:<shared>:parameter/zuz/release/images/*"
  }
}

# envs/staging's zuz-plan: trusts the plan role alone, ReadOnlyAccess, and an explicit deny on every data read. Only the plan role's
# resources are planned (a targeted plan against the mocks: nothing is applied, so nothing needs cleaning up), so the rest of the root
# needs no stand-ins.
run "staging_zuz_plan_denies_every_data_read" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    preview_ecr_registry    = "111111111111.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
  }

  plan_options {
    target = [aws_iam_role.plan, aws_iam_role_policy_attachment.plan_read_only, aws_iam_role_policy.plan_deny]
  }

  assert {
    condition     = aws_iam_role.plan.name == "zuz-plan"
    error_message = "the role the plan role assumes is staging's zuz-plan"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan_trust.statement : flatten([for p in s.principals : tolist(p.identifiers)])
    ])) == toset(["arn:aws:iam::111111111111:role/zuz-github-plan"]) && toset(one(data.aws_iam_policy_document.plan_trust.statement).actions) == toset(["sts:AssumeRole"])
    error_message = "zuz-plan trusts the shared account's zuz-github-plan alone (not the CI roles)"
  }

  assert {
    condition     = aws_iam_role_policy_attachment.plan_read_only.policy_arn == "arn:aws:iam::aws:policy/ReadOnlyAccess"
    error_message = "zuz-plan reads configuration through ReadOnlyAccess"
  }

  assert {
    condition = length(setsubtract(toset([
      "secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue", "kms:Decrypt", "s3:GetObject*", "dynamodb:GetItem",
      "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:PartiQL*", "logs:GetLogEvents", "logs:FilterLogEvents",
      "logs:StartQuery", "logs:GetQueryResults", "lambda:GetFunction", "ec2:GetPasswordData", "sqs:ReceiveMessage",
      "rds:DownloadDBLogFilePortion", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage",
      "rds:DownloadCompleteDBLogFile", "logs:StartLiveTail", "lambda:GetFunctionConfiguration", "ssm:GetCommandInvocation",
      "dynamodb:GetRecords", "kinesis:GetRecords", "athena:GetQueryResults", "cognito-identity:GetCredentialsForIdentity",
      "s3:GetDataAccess", "es:ESHttpGet", "pi:GetDimensionKeyDetails", "lightsail:GetBucketAccessKeys",
      # Secret material and personal data that ReadOnlyAccess v192 returns through describe/list calls (AdminGet* covers AdminGetUser).
      "apigateway:GET", "cognito-idp:ListUsers", "cognito-idp:ListUsersInGroup", "cognito-idp:AdminGet*",
      "cognito-idp:DescribeUserPoolClient", "states:DescribeExecution", "states:GetExecutionHistory",
      "ec2:DescribeLaunchTemplateVersions", "ec2:DescribeInstanceAttribute", "codebuild:BatchGetProjects",
      "codebuild:BatchGetBuilds", "glue:GetConnection", "glue:GetConnections", "cloudtrail:LookupEvents",
      "amplify:GetApp", "amplify:GetBranch", "appsync:ListApiKeys", "batch:DescribeJobDefinitions",
      "elasticbeanstalk:DescribeConfigurationSettings", "identitystore:DescribeUser", "identitystore:ListUsers",
      "mobiletargeting:GetEndpoint", "connect:DescribeUser", "ses:GetContact", "ses:ListContacts",
      ]), toset(one([
        for s in data.aws_iam_policy_document.plan_deny.statement : s.actions if s.sid == "DenyDataReads"
    ])))) == 0
    error_message = "the deny covers the card's list and the other data reads found in ReadOnlyAccess"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.effect == "Deny"
      ]) && toset(one([
        for s in data.aws_iam_policy_document.plan_deny.statement : s.resources if s.sid == "DenyDataReads"
    ])) == toset(["*"])
    error_message = "every statement denies, over every resource"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.actions if s.sid == "DenyParameterValues"
      ])) == toset(["ssm:GetParameter*"]) && toset(one([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.not_resources if s.sid == "DenyParameterValues"
      ])) == toset([
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-image-tag",
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/preview/*",
    ])
    error_message = "parameter values are denied except the deployed image tag and the preview exports this root manages"
  }

  assert {
    condition     = aws_iam_role_policy.plan_deny.role == "zuz-plan" && aws_iam_role_policy_attachment.plan_read_only.role == "zuz-plan"
    error_message = "the deny and ReadOnlyAccess are attached to zuz-plan"
  }

  assert {
    condition     = aws_iam_role_policy.plan_deny.policy == data.aws_iam_policy_document.plan_deny.json && aws_iam_role.plan.assume_role_policy == data.aws_iam_policy_document.plan_trust.json
    error_message = "zuz-plan carries the deny document and the trust document above"
  }
}

# The whole-root plan of envs/staging below needs the database's security group and the alarms module's outputs, which a mocked
# plan cannot know; the oidc module runs have no such modules, so these overrides do not touch them.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.il-central-1.rds.amazonaws.com"
    port                   = 5432
    database_name          = "club"
    security_group_id      = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:il-central-1:444444444444:db:zuz"
    instance_identifier    = "zuz"
    master_user_secret_arn = "arn:aws:secretsmanager:il-central-1:444444444444:secret:rds-master-AbCdEf"
    replica_address        = null
  }
}

override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:444444444444:zuz-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:444444444444:zuz-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["zuz-money-path", "zuz-infrastructure"]
    alarm_descriptions = []
  }
}

# The refresh reads the task definitions (ecs:DescribeTaskDefinition stays allowed on zuz-plan), so a pull request could print every
# container's plain environment. That is safe only while no environment value comes from a sensitive input: secrets reach tasks as
# Secrets Manager references. A mocked whole-root plan of envs/staging checks every service's environment and the preview db tool.
run "staging_certificate_for_the_environment_check" {
  command = apply

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    preview_ecr_registry    = "111111111111.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_container_environment_holds_no_sensitive_value" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    preview_ecr_registry    = "111111111111.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
    markets                 = ["il", "us"]
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(values(module.api), values(module.jit), values(module.worker), [module.admin, module.console]) : [
        for k, v in m.environment : !issensitive(v)
      ]
    ]))
    error_message = "no container environment value of a staging service comes from a sensitive input (secrets go in `secrets`, as ARNs)"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(values(module.api), values(module.jit), values(module.worker), [module.admin, module.console]) : [
        for k, v in m.environment : !can(regex("(?i)(password|passwd|secret|private_key|api_key|client_secret)$", k))
      ]
    ]))
    error_message = "no container environment variable is named like a secret"
  }

  assert {
    condition     = !issensitive(aws_ecs_task_definition.db_tool.container_definitions)
    error_message = "the preview db tool's container definition holds no sensitive value"
  }

  # T-0076: staging's zuz-deploy trusts exactly the non-prod role, the prod role (the gate reads the record) and the staging-deploy role;
  # T-1482 adds the standing preview's role (preview-app.yml on main), and no release, plan or handoff role.
  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.deploy_trust.statement : [for p in st.principals : tolist(p.identifiers)]
      ])) == toset([
      "arn:aws:iam::111111111111:role/zuz-github-ci",
      "arn:aws:iam::111111111111:role/zuz-github-ci-prod",
      "arn:aws:iam::111111111111:role/zuz-github-staging-deploy",
      "arn:aws:iam::111111111111:role/zuz-github-preview-app",
    ])
    error_message = "staging's zuz-deploy trusts zuz-github-ci, zuz-github-ci-prod, zuz-github-staging-deploy and zuz-github-preview-app, and nothing else (T-0076, T-1482)"
  }
}

# ---- the handoff role and the prod pipeline (T-0078) -----------------------------------------------------------------
# GitHub reaches prod only by proposing a tag: release.yml on main assumes zuz-github-prod-handoff, which may only assume the pipeline's
# starter role (T-0084). No role that trusts the GitHub provider names prod's deploy role, prod's state, the pipeline's deploy build
# role or a codepipeline action; the prod CI role trusts the deploy build role alone.

run "the_handoff_role_trusts_exactly_release_yml_on_main" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length(data.aws_iam_policy_document.trust_handoff.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_handoff.statement :
      (st.effect == null || st.effect == "Allow") && toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      alltrue([for p in st.principals : p.type == "Federated" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"])]) &&
      toset([for c in st.condition : "${c.test} ${c.variable} ${join(",", c.values)}"]) == toset([
        "StringEquals token.actions.githubusercontent.com:aud sts.amazonaws.com",
        "StringEquals token.actions.githubusercontent.com:sub repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
      ])
    ])
    error_message = "the handoff role trusts the provider with aud sts.amazonaws.com and exactly release.yml on refs/heads/main (StringEquals, no environment)"
  }

  assert {
    condition     = aws_iam_role.handoff.name == "zuz-github-prod-handoff" && output.handoff_role_arn == aws_iam_role.handoff.arn
    error_message = "the handoff role is zuz-github-prod-handoff, and the module outputs its ARN"
  }
}

run "the_handoff_role_may_only_assume_the_starter" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length(data.aws_iam_policy_document.handoff.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.handoff.statement :
      (st.effect == null || st.effect == "Allow") && tolist(st.actions) == tolist(["sts:AssumeRole"]) &&
      tolist(st.resources) == tolist(["arn:aws:iam::333333333333:role/zuz-prod-pipeline-start"]) && try(length(st.condition), 0) == 0
    ])
    error_message = "the handoff role's policy is one statement: sts:AssumeRole on exactly the prod pipeline's starter role"
  }
}

run "no_github_role_reaches_prod_or_the_pipeline" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Every role that trusts the GitHub provider; the prod role is not one of them.
  assert {
    condition = alltrue([
      for d in [data.aws_iam_policy_document.trust, data.aws_iam_policy_document.trust_plan, data.aws_iam_policy_document.trust_staging_deploy, data.aws_iam_policy_document.trust_release, data.aws_iam_policy_document.trust_handoff, data.aws_iam_policy_document.trust_preview_app] :
      anytrue([for st in d.statement : anytrue([for p in st.principals : p.type == "Federated"])])
    ]) && !anytrue([for st in data.aws_iam_policy_document.trust_prod.statement : anytrue([for p in st.principals : p.type == "Federated"])])
    error_message = "the six GitHub roles trust the provider, and the prod role does not"
  }

  assert {
    condition = !anytrue(flatten([
      for st in concat(
        data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.plan.statement, data.aws_iam_policy_document.staging_deploy.statement,
        data.aws_iam_policy_document.release.statement, data.aws_iam_policy_document.handoff.statement, data.aws_iam_policy_document.preview_app.statement,
        ) : concat(
        [for a in try(tolist(st.actions), []) : startswith(lower(a), "codepipeline:") || a == "*"],
        [for r in try(tolist(st.resources), []) : (
          r == "arn:aws:iam::333333333333:role/zuz-deploy" || r == "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy" ||
          strcontains(r, "envs/prod") || strcontains(r, "/*/") || (startswith(r, "arn:aws:iam::333333333333:") && r != "arn:aws:iam::333333333333:role/zuz-prod-pipeline-start")
        )],
      )
    ]))
    error_message = "a role that trusts the GitHub provider names prod's deploy role, prod's (or the pipeline's) state, the deploy build role, a codepipeline action or another prod-account role"
  }
}

# Broken versions: the evaluators these runs use must refuse documents that would open prod. Each tuple element is a trust (or the
# handoff policy) as a list of statements: the module's own first, then broken copies. The expected list says which pass.
run "the_prod_trust_evaluators_catch_broken_trusts" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = [
      for doc in [
        data.aws_iam_policy_document.trust_prod.statement,
        # T-0070's trust: the default-shape environment:prod subject.
        [{ effect = "Allow", actions = ["sts:AssumeRoleWithWebIdentity"], principals = [{ type = "Federated", identifiers = ["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"] }], condition = [{ test = "StringEquals", variable = "token.actions.githubusercontent.com:sub", values = ["repo:acme@7/club@9:environment:prod"] }] }],
        # The deploy build plus a GitHub pattern over every subject.
        [{ effect = "Allow", actions = ["sts:AssumeRole"], principals = [{ type = "AWS", identifiers = ["arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"] }], condition = [] },
        { effect = "Allow", actions = ["sts:*"], principals = [{ type = "Federated", identifiers = ["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"] }], condition = [{ test = "StringLike", variable = "token.actions.githubusercontent.com:sub", values = ["repo:acme@7/club@9:*"] }] }],
        # The deploy build plus the shared account's root (anyone there with sts:AssumeRole).
        [{ effect = "Allow", actions = ["sts:AssumeRole"], principals = [{ type = "AWS", identifiers = ["arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", "arn:aws:iam::444444444444:root"] }], condition = [] }],
        # Any principal.
        [{ effect = "Allow", actions = ["sts:AssumeRole"], principals = [{ type = "AWS", identifiers = ["*"] }], condition = [] }],
        # A role of the same name in the shared account.
        [{ effect = "Allow", actions = ["sts:AssumeRole"], principals = [{ type = "AWS", identifiers = ["arn:aws:iam::444444444444:role/zuz-prod-pipeline-deploy"] }], condition = [] }],
        ] : (
        # No GitHub subject is admitted (the first run's evaluator)...
        !anytrue([
          for s in ["repo:acme@7/club@9:environment:prod", "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main"] : anytrue([
            for st in doc : (
              (try(st.effect, null) == null || st.effect == "Allow") &&
              length(setintersection(toset(st.actions), toset(["sts:AssumeRoleWithWebIdentity", "sts:*", "*"]))) > 0 &&
              anytrue([for p in try(tolist(st.principals), []) : p.type == "*" || contains(p.identifiers, "*") || p.type == "Federated"]) &&
              alltrue([
                for c in try(tolist(st.condition), []) : c.test == "StringEquals" ? contains(c.values, s) : (
                  c.test == "StringLike" ? anytrue([for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", s))]) : true
                ) if c.variable == "token.actions.githubusercontent.com:sub"
              ])
            )
          ])
        ]) &&
        # ...and the principals allowed sts:AssumeRole are exactly the deploy build role.
        toset(flatten([
          for st in doc : [for p in try(tolist(st.principals), []) : [for i in p.identifiers : "${p.type} ${i}"]]
          if(try(st.effect, null) == null || st.effect == "Allow") && length(setintersection(toset(st.actions), toset(["sts:AssumeRole", "sts:*", "*"]))) > 0
        ])) == toset(["AWS arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"])
      )
    ] == [true, false, false, false, false, false]
    error_message = "the prod trust evaluator passes the module's trust and refuses each broken one (GitHub subject, GitHub pattern, extra root, any principal, shared-account role)"
  }

  assert {
    condition = [
      for doc in [
        data.aws_iam_policy_document.handoff.statement,
        [{ effect = "Allow", actions = ["sts:AssumeRole", "codepipeline:StartPipelineExecution"], resources = ["arn:aws:iam::333333333333:role/zuz-prod-pipeline-start"] }],
        [{ effect = "Allow", actions = ["sts:AssumeRole"], resources = ["arn:aws:iam::333333333333:role/*"] }],
        [{ effect = "Allow", actions = ["sts:AssumeRole"], resources = ["arn:aws:iam::333333333333:role/zuz-prod-pipeline-start", "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"] }],
        ] : length(doc) == 1 && alltrue([
          for st in doc : (try(st.effect, null) == null || st.effect == "Allow") && tolist(st.actions) == tolist(["sts:AssumeRole"]) &&
          tolist(st.resources) == tolist(["arn:aws:iam::333333333333:role/zuz-prod-pipeline-start"])
      ])
    ] == [true, false, false, false]
    error_message = "the handoff evaluator passes the module's policy and refuses a codepipeline action, a wildcard role and the deploy build role"
  }
}

# The module's default: the prod role keeps T-0074's closed trust (root Allow overridden by a Deny of every principal), so applying
# envs/shared before envs/prod-pipeline neither fails (no trust names a missing role) nor opens prod; the handoff role already exists.
run "before_the_prod_pipeline_cutover_the_prod_role_trusts_nobody" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    prod_pipeline_cutover = false
  }

  assert {
    condition = length(data.aws_iam_policy_document.trust_prod.statement) == 2 && alltrue([
      for st in data.aws_iam_policy_document.trust_prod.statement : st.effect == "Deny" ? (
        alltrue([for p in st.principals : p.type == "AWS" && toset(p.identifiers) == toset(["*"])]) && contains(st.actions, "sts:AssumeRole") && contains(st.actions, "sts:AssumeRoleWithWebIdentity")
        ) : (
        toset(st.actions) == toset(["sts:AssumeRole"]) && alltrue([for p in st.principals : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::444444444444:root"])])
      )
    ]) && !strcontains(jsonencode(data.aws_iam_policy_document.trust_prod.statement), "zuz-prod-pipeline")
    error_message = "before the cut-over the prod trust is the root's Allow plus a Deny of every principal, and names no pipeline role"
  }

  assert {
    condition     = aws_iam_role.handoff.name == "zuz-github-prod-handoff"
    error_message = "the handoff role exists before the cut-over, so envs/prod-pipeline's starter role can trust it"
  }
}

run "the_handoff_role_cannot_take_the_ci_role_name" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    handoff_role_name = "zuz-github-ci"
  }
  expect_failures = [aws_iam_role.handoff]
}

run "the_handoff_role_cannot_take_the_prod_role_name" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    handoff_role_name = "zuz-github-ci-prod"
  }
  expect_failures = [aws_iam_role.handoff]
}

run "the_handoff_role_cannot_take_the_plan_role_name" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    handoff_role_name = "zuz-github-plan"
  }
  expect_failures = [aws_iam_role.handoff]
}

run "the_handoff_role_cannot_take_the_staging_deploy_role_name" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    handoff_role_name = "zuz-github-staging-deploy"
  }
  expect_failures = [aws_iam_role.handoff]
}

run "the_handoff_role_cannot_take_the_release_role_name" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    handoff_role_name = "zuz-github-release"
  }
  expect_failures = [aws_iam_role.handoff]
}

# Both pipeline roles in the shared account (prod_deploy_role_arn moved with them, so only the shared-account check can refuse it).
run "the_pipeline_roles_cannot_be_in_the_shared_account" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    prod_deploy_role_arn           = "arn:aws:iam::444444444444:role/zuz-deploy"
    prod_pipeline_deploy_role_arn  = "arn:aws:iam::444444444444:role/zuz-prod-pipeline-deploy"
    prod_pipeline_starter_role_arn = "arn:aws:iam::444444444444:role/zuz-prod-pipeline-start"
  }
  expect_failures = [aws_iam_role.ci_prod]
}

run "the_deploy_build_role_must_be_in_prod_s_account" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    prod_pipeline_deploy_role_arn = "arn:aws:iam::222222222222:role/zuz-prod-pipeline-deploy"
  }
  expect_failures = [var.prod_pipeline_deploy_role_arn]
}

run "the_starter_role_cannot_be_a_wildcard" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    prod_pipeline_starter_role_arn = "arn:aws:iam::333333333333:role/*"
  }
  expect_failures = [var.prod_pipeline_starter_role_arn]
}

run "the_prod_role_cannot_be_given_the_pipeline_s_state" {
  command = plan
  module {
    source = "./modules/oidc"
  }
  variables {
    prod_state_object_keys = ["envs/prod.tfstate", "envs/prod-pipeline.tfstate"]
  }
  expect_failures = [var.prod_state_object_keys]
}

# T-1309: deploy.yml's verify job describes the release replica (T-1319) before staging rolls. The non-prod role may describe images in
# the replica repositories and do nothing else there; no statement that writes names them.
run "the_non_prod_role_describes_the_release_replica_and_cannot_write_it" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    release_replica_repository_arns = [
      "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/api",
      "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/worker",
    ]
  }

  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "EcrReleaseReplicaDescribe"])) == toset([
      "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/api",
      "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/worker",
    ]) && toset(one([for s in data.aws_iam_policy_document.ci.statement : s.actions if s.sid == "EcrReleaseReplicaDescribe"])) == toset(["ecr:DescribeImages"])
    error_message = "the replica repositories are in a read statement that allows ecr:DescribeImages alone"
  }

  # Broken version: any statement but the describe one that names a replica ARN (a push, a pull, a policy change) fails this.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.ci.statement :
      s.sid == "EcrReleaseReplicaDescribe" || length(setintersection(toset(s.resources), toset(var.release_replica_repository_arns))) == 0
    ])
    error_message = "no other statement of the non-prod role names a replica repository"
  }

  assert {
    condition = !anytrue(flatten([
      for s in data.aws_iam_policy_document.release.statement : [for r in s.resources : contains(var.release_replica_repository_arns, r)]
      ])) && !anytrue(flatten([
      for s in data.aws_iam_policy_document.ci.statement : [for a in s.actions : contains(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"], a) && length(setintersection(toset(s.resources), toset(var.release_replica_repository_arns))) > 0]
    ]))
    error_message = "nobody pushes to the replica from here: the release role's statements and every push action exclude the replica ARNs"
  }
}

run "a_preview_repository_is_not_a_release_replica" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    release_replica_repository_arns = ["arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/api"]
  }

  expect_failures = [var.release_replica_repository_arns]
}

run "without_a_replica_the_non_prod_role_has_no_replica_statement" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.ci.statement : s.sid if s.sid == "EcrReleaseReplicaDescribe"]) == 0
    error_message = "no replica ARNs, no statement (an empty resource list is not valid IAM)"
  }
}

# ---- the standing preview's role (T-1482) -----------------------------------------------------------------------------
# preview-app.yml on main runs as its own role, zuz-github-preview-app: it pushes the zuz-preview/<app> images, reads and writes the one
# state object preview/app.tfstate, assumes staging's zuz-deploy and writes one Route 53 name. The per-PR role loses preview/app.tfstate.

run "the_preview_app_role_trusts_exactly_preview_app_yml_on_main" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length(data.aws_iam_policy_document.trust_preview_app.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_preview_app.statement :
      (st.effect == null || st.effect == "Allow") && toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length(tolist(st.principals)) == 1 && alltrue([
        for p in st.principals : p.type == "Federated" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"])
      ])
    ])
    error_message = "one Allow of sts:AssumeRoleWithWebIdentity to the GitHub provider alone"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_preview_app.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
    ])
    error_message = "the preview-app role trusts exactly one subject: preview-app.yml on main"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_preview_app.statement : [
        for c in st.condition : c.test == "StringEquals" && alltrue([for v in c.values : !can(regex("[*?]|pull_request|environment:", v))])
      ]
    ]))
    error_message = "every condition is StringEquals: no StringLike, no wildcard, no pull_request and no environment: subject"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_preview_app.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud" && c.test == "StringEquals"]
    ])) == toset(["sts.amazonaws.com"])
    error_message = "the STS audience is checked"
  }

  assert {
    condition = (
      aws_iam_role.preview_app.name == "zuz-github-preview-app" &&
      aws_iam_role.preview_app.assume_role_policy == data.aws_iam_policy_document.trust_preview_app.json &&
      aws_iam_role_policy.preview_app.policy == data.aws_iam_policy_document.preview_app.json &&
      aws_iam_role_policy.preview_app.role == aws_iam_role.preview_app.id
    )
    error_message = "the preview-app role carries its own trust and permissions"
  }
}

run "the_preview_app_role_refuses_every_other_job_and_no_other_role_trusts_it" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # preview-app.yml from a pull request or another branch (also claiming main's workflow ref), on an environment, another workflow on
  # main, and the other roles' own workflows.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme@7/club@9:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/pull/7/merge",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/evil",
        "repo:acme@7/club@9:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:other@8/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:other/club/.github/workflows/preview-app.yml@refs/heads/main",
        "repo:acme@7/club@9:ref:refs/heads/main",
        ] : !anytrue(flatten([
          for st in data.aws_iam_policy_document.trust_preview_app.statement : [
            for c in st.condition : contains(c.values, p) if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the preview-app role trusts a job other than preview-app.yml on main"
  }

  # No other role trusts preview-app.yml on main (anchored-regex StringLike evaluation), and the prod role admits no GitHub subject.
  assert {
    condition = !anytrue(flatten([
      for st in concat(
        data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement, data.aws_iam_policy_document.trust_staging_deploy.statement,
        data.aws_iam_policy_document.trust_release.statement, data.aws_iam_policy_document.trust_handoff.statement,
        ) : [
        for c in st.condition : [
          for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main"))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "another role trusts preview-app.yml on main: only the preview-app role may"
  }

  # And the preview-app role trusts no other role's subject.
  assert {
    condition = !anytrue(flatten([
      for st in data.aws_iam_policy_document.trust_preview_app.statement : [
        for c in st.condition : [
          for v in c.values : contains([
            "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
            "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
            "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
          ], v)
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "the preview-app role trusts another role's subject"
  }
}

run "the_preview_app_role_reaches_its_own_state_and_one_dns_name_only" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Everything it may do, listed (the card's review note: ecr:GetAuthorizationToken, the image check and push, the state bucket's
  # ListBucket / GetBucketVersioning scoped to preview/app.tfstate, mirroring the PR role's state statement).
  assert {
    condition = toset(flatten([for s in data.aws_iam_policy_document.preview_app.statement : s.actions])) == toset([
      "ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload",
      "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:DescribeImages", "ecr:DescribeRepositories", "ecr:GetDownloadUrlForLayer", "ecr:ListImages",
      "ecr:GetAuthorizationToken",
      "sts:AssumeRole", "sts:TagSession",
      "s3:ListBucket", "s3:GetBucketVersioning", "s3:GetObject", "s3:PutObject",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable",
      "kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey",
      "route53:ChangeResourceRecordSets", "route53:GetHostedZone", "route53:ListResourceRecordSets", "route53:GetChange",
    ])
    error_message = "the preview-app role pushes and checks preview images, logs in, assumes staging's deploy role, keeps its own state and lock, uses the state key and writes one Route 53 name, nothing else"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "TerraformStateObjects"])) == toset(["arn:aws:s3:::tfstate/preview/app.tfstate"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "TerraformStateObjects"])) == toset(["s3:GetObject", "s3:PutObject"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"])) == toset(["tfstate/preview/app.tfstate*"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"])) == toset(["preview/app.tfstate*", "env:/*"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "TerraformStateBucket"])) == toset(["s3:ListBucket", "s3:GetBucketVersioning"])
    )
    error_message = "the state grant is exactly preview/app.tfstate: the object (get and put, never delete), its lock items and the bucket listing"
  }

  # No per-PR preview state, no staging, no prod state.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.preview_app.statement : alltrue([
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : !can(regex("preview/pr-|envs/|prod|333333333333", r))
      ])
    ])
    error_message = "no per-PR preview state, no staging or prod state and nothing of prod's account in the preview-app role's policy"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "Route53Records"])) == toset(["route53:ChangeResourceRecordSets"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "Route53Records"])) == toset(["arn:aws:route53:::hostedzone/Z000000000000"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : one([for c in s.condition : c.values if c.variable == "route53:ChangeResourceRecordSetsNormalizedRecordNames"]) if s.sid == "Route53Records"])) == toset(["preview.staging.example.com"]) &&
      alltrue([for s in data.aws_iam_policy_document.preview_app.statement : one(s.condition).test == "ForAllValues:StringLike" if s.sid == "Route53Records"])
    )
    error_message = "the record write is on the staging zone with exactly the name preview.<staging domain>: no wildcard, no staging subdomain, no apex"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "Route53ReadZone"])) == toset(["route53:GetHostedZone", "route53:ListResourceRecordSets"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "Route53ReadZone"])) == toset(["arn:aws:route53:::hostedzone/Z000000000000"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "Route53Read"])) == toset(["route53:GetChange"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "Route53Read"])) == toset(["arn:aws:route53:::change/*"])
    )
    error_message = "the three Route 53 read actions: GetHostedZone and ListResourceRecordSets on the zone, GetChange on changes"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "TerraformStateKey"])) == toset(["arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "TerraformStateKey"])) == toset(["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"])
    )
    error_message = "the KMS grant is the state key only: encrypt, decrypt and generate a data key"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "AssumeDeployRoles"])) == toset(["arn:aws:iam::222222222222:role/zuz-deploy"]) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "EcrStandingPush"])) == toset(var.standing_repository_arns) &&
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.resources if s.sid == "EcrLogin"])) == toset(["*"])
    )
    error_message = "it assumes staging's zuz-deploy alone and pushes only to the standing repositories"
  }

  assert {
    condition = !anytrue(flatten([
      for s in data.aws_iam_policy_document.preview_app.statement : [for r in s.resources : strcontains(r, "repository/zuz/") || strcontains(r, "zuz-deploy-record") || strcontains(r, "zuz/release")]
    ]))
    error_message = "no release repository, no release record and no zuz-deploy-record in the preview-app role's policy"
  }
}

run "the_non_prod_role_cannot_reach_the_standing_preview_state" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition     = var.state_object_keys == tolist(["preview/pr-*"])
    error_message = "the per-PR role's keys are exactly preview/pr-*"
  }

  # IAM StringLike evaluated as an anchored regex over every resource, lock key and listing prefix the per-PR role holds: none matches
  # the standing state, its lock item or its digest item; the per-PR state keeps matching.
  assert {
    condition = !anytrue(flatten([
      for s in data.aws_iam_policy_document.ci.statement : [
        for v in concat(
          [for r in s.resources : replace(r, "arn:aws:s3:::", "") if startswith(r, "arn:aws:s3:::")],
          flatten([for c in s.condition : tolist(c.values) if c.variable == "dynamodb:LeadingKeys" || c.variable == "s3:prefix"]),
          ) : [
          for t in ["tfstate/preview/app.tfstate", "tfstate/preview/app.tfstate-md5", "preview/app.tfstate"] :
          can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", t))
        ]
      ] if contains(["TerraformStateObjects", "TerraformStateLock", "TerraformStateBucket"], s.sid)
    ]))
    error_message = "a statement of the per-PR role matches preview/app.tfstate, its lock item or its digest"
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.ci.statement : anytrue([
        for r in s.resources : can(regex("^${replace(replace(replace(r, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "arn:aws:s3:::tfstate/preview/pr-123.tfstate"))
      ]) if s.sid == "TerraformStateObjects"
    ])
    error_message = "the per-PR role keeps preview/pr-<n>.tfstate"
  }

  # The standing role never reaches a per-PR object.
  assert {
    condition = !anytrue([
      for s in data.aws_iam_policy_document.preview_app.statement : anytrue([
        for r in s.resources : can(regex("^${replace(replace(replace(r, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "arn:aws:s3:::tfstate/preview/pr-123.tfstate"))
      ]) if s.sid == "TerraformStateObjects"
    ])
    error_message = "the preview-app role reaches a per-PR state object"
  }
}

run "the_non_prod_role_cannot_be_given_the_standing_preview_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_a_prefix_of_the_standing_preview_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/pr-*", "preview/a*"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_the_standing_preview_state_exactly" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/pr-*", "preview/app.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_preview_app_yml" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "preview-app.yml", context = "ref:refs/heads/main" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_preview_app_role_cannot_be_given_a_pull_request" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = [{ workflow = "preview-app.yml", context = "pull_request" }]
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_cannot_be_given_an_environment" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = [{ workflow = "preview-app.yml", context = "environment:staging" }]
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_cannot_be_given_another_workflow" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = [{ workflow = "preview.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_cannot_be_given_release_yml" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = [
      { workflow = "preview-app.yml", context = "ref:refs/heads/main" },
      { workflow = "release.yml", context = "ref:refs/heads/main" },
    ]
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_cannot_be_given_a_wildcard_or_a_path" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = [{ workflow = "../preview-app.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_needs_a_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_subjects = []
  }

  expect_failures = [var.preview_app_subjects]
}

run "the_preview_app_role_cannot_take_another_role_s_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.preview_app]
}

run "the_preview_app_role_cannot_take_the_release_role_s_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_role_name = "zuz-github-release"
  }

  expect_failures = [aws_iam_role.preview_app]
}

run "the_preview_app_role_must_be_named_zuz" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    preview_app_role_name = "github-preview-app"
  }

  expect_failures = [aws_iam_role.preview_app]
}

run "the_prod_trust_is_unchanged_by_the_preview_app_role" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length(data.aws_iam_policy_document.trust_prod.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_prod.statement :
      st.effect == "Allow" && toset(st.actions) == toset(["sts:AssumeRole"]) && length(tolist(st.principals)) == 1 && alltrue([
        for p in st.principals : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy"])
      ])
    ])
    error_message = "the prod role still trusts the prod pipeline's deploy build role alone"
  }

  assert {
    condition = toset(flatten([for s in data.aws_iam_policy_document.ci_prod.statement : s.actions])) == toset([
      "ssm:GetParameter", "sts:AssumeRole", "sts:TagSession", "s3:ListBucket", "s3:GetBucketVersioning", "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable", "kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey",
      "route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone", "route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName",
    ]) && toset(one([for s in data.aws_iam_policy_document.ci_prod.statement : s.resources if s.sid == "TerraformStateObjects"])) == toset(["arn:aws:s3:::tfstate/envs/prod.tfstate"])
    error_message = "the prod role's permissions are unchanged"
  }
}

# ---- immutable claims (T-1531) ---------------------------------------------------------------------------------------
# GitHub forces immutable subject claims on this repository: the `repo` claim carries the owner and repository ids
# (`<owner>@<id>/<repo>@<id>`), while job_workflow_ref keeps the plain `<owner>/<repo>/...` path. The module takes the exact claim
# value as its own variable, github_repository_subject (no default: a derived one would silently render the shape that fails). The
# fixture values below (acme@7/club@9) are not the real ids; the real ones are the owner's tfvars line (docs/setup/release.md).
# The subject shapes were verified on 2026-12-13 with the T-0074 step-3 probe (PRs #946 and #947).

# O1: an exact value with both ids and the same names as github_repository; never a wildcard, never another repository's.
run "github_repository_subject_is_exact" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_release.statement) : [
        for c in st.condition : [for v in c.values : startswith(v, "repo:acme@7/club@9:")] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "an accepted github_repository_subject (acme@7/club@9) is rendered in the repo field of every subject"
  }
}

run "github_repository_subject_refuses_the_plain_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme/club"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_an_owner_wildcard" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@*/club@9"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_repository_wildcard" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7/club@*"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_colon" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7/club@9:x"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_missing_repository_id" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7/club@"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_empty" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = ""
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_must_name_the_same_repository" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "other@7/club@9"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_must_name_the_same_repository_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7/evil@9"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_second_owner_id" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7@8/club@9"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_leading_space" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = " acme@7/club@9"
  }

  expect_failures = [var.github_repository_subject]
}

run "github_repository_subject_refuses_a_trailing_newline" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    github_repository_subject = "acme@7/club@9\n"
  }

  expect_failures = [var.github_repository_subject]
}

# O2: every subject of every GitHub role carries the ids in `repo`, and every job_workflow_ref path stays plain.
run "the_subjects_use_the_immutable_repo_claim" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for st in concat(
        data.aws_iam_policy_document.trust.statement,
        data.aws_iam_policy_document.trust_release.statement,
        data.aws_iam_policy_document.trust_handoff.statement,
        data.aws_iam_policy_document.trust_staging_deploy.statement,
        data.aws_iam_policy_document.trust_plan.statement,
        data.aws_iam_policy_document.trust_preview_app.statement,
        ) : [
        for c in st.condition : [
          for v in c.values : startswith(v, "repo:acme@7/club@9:") && strcontains(v, ":job_workflow_ref:acme/club/.github/workflows/") && !strcontains(v, "job_workflow_ref:acme@")
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "every rendered subject names repo:acme@7/club@9 and a plain job_workflow_ref path (acme/club/.github/workflows/), never job_workflow_ref:acme@"
  }

  # Six roles, and none of them is empty (so the alltrue above is not vacuous).
  assert {
    condition = alltrue([
      for d in [
        data.aws_iam_policy_document.trust.statement,
        data.aws_iam_policy_document.trust_release.statement,
        data.aws_iam_policy_document.trust_handoff.statement,
        data.aws_iam_policy_document.trust_staging_deploy.statement,
        data.aws_iam_policy_document.trust_plan.statement,
        data.aws_iam_policy_document.trust_preview_app.statement,
      ] : length(flatten([for st in d : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]])) > 0
    ])
    error_message = "each of the six GitHub roles has a subject condition"
  }

  assert {
    condition = toset(flatten([for st in data.aws_iam_policy_document.trust_handoff.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
      ]) && toset(flatten([for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]])) == toset([
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      ]) && toset(flatten([for st in data.aws_iam_policy_document.trust_plan.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]])) == toset([
      "repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/*/merge",
      ]) && toset(flatten([for st in data.aws_iam_policy_document.trust_preview_app.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
    ])
    error_message = "the handoff, staging-deploy, plan and preview-app roles trust exactly their one immutable-shape subject"
  }
}

# O3: the pre-card plain-name shape, a wrong repository id, a wrong owner id and another repository name match no pattern or exact
# value of any of the six GitHub roles (IAM's StringLike evaluated as an anchored regex, as above); the right shape does.
run "the_plain_name_and_wrong_ids_are_refused" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for prefix in ["repo:acme/club:", "repo:acme@7/club@8:", "repo:acme@6/club@9:", "repo:acme@7/evil@9:"] : [
        for suffix in [
          "pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
          "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
          "environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
          "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
          "environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
          "pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
          "pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
          "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
          ] : !anytrue(flatten([
            for st in concat(
              data.aws_iam_policy_document.trust.statement,
              data.aws_iam_policy_document.trust_release.statement,
              data.aws_iam_policy_document.trust_handoff.statement,
              data.aws_iam_policy_document.trust_staging_deploy.statement,
              data.aws_iam_policy_document.trust_plan.statement,
              data.aws_iam_policy_document.trust_preview_app.statement,
              ) : [
              for c in st.condition : [
                for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "${prefix}${suffix}"))
              ] if c.variable == "token.actions.githubusercontent.com:sub"
            ]
        ]))
      ]
    ]))
    error_message = "a plain-name subject, a wrong repository id, a wrong owner id or another repository name is trusted by one of the six GitHub roles"
  }

  # Positive control (the check above is not vacuous): each of those jobs in the right shape IS trusted by some role.
  assert {
    condition = alltrue([
      for suffix in [
        "pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
        "pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview-app.yml@refs/heads/main",
        ] : anytrue(flatten([
          for st in concat(
            data.aws_iam_policy_document.trust.statement,
            data.aws_iam_policy_document.trust_release.statement,
            data.aws_iam_policy_document.trust_handoff.statement,
            data.aws_iam_policy_document.trust_staging_deploy.statement,
            data.aws_iam_policy_document.trust_plan.statement,
            data.aws_iam_policy_document.trust_preview_app.statement,
            ) : [
            for c in st.condition : [
              for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:${suffix}"))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "each right-shape subject is trusted by one of the six GitHub roles"
  }
}

# O4: a merged-then-closed pull request. GitHub's token for it carries the BASE branch as its ref (refs/heads/main), so preview.yml's
# destroy-on-merge (T-1384) can never match the refs/pull/*/merge pattern: it gets its own exact StringEquals value, preview.yml only.
run "a_merged_pull_request_closes_its_preview" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = length([
      for v in flatten([
        for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ]) : v if v == "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main"
    ]) == 1
    error_message = "the merged-then-closed preview subject is in the StringEquals statement exactly once"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ])) == toset([
      "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
      "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
    ])
    error_message = "the exact subjects are the two of T-0074 and the one merged-PR preview subject, and nothing else"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringLike"]
      ])) == toset([
      "repo:acme@7/club@9:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/*/merge",
    ])
    error_message = "the StringLike statement still holds only the refs/pull/*/merge pattern"
  }

  # The same subject for another workflow, another ref or another context is matched by no GitHub role.
  assert {
    condition = alltrue(flatten([
      for p in [
        "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/other",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/other:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme@7/club@9:pull_request:ref:refs/heads/other:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/other",
        "repo:acme@7/club@9:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme@7/club@9:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        "repo:acme/club:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        ] : !anytrue(flatten([
          for st in concat(
            data.aws_iam_policy_document.trust.statement,
            data.aws_iam_policy_document.trust_release.statement,
            data.aws_iam_policy_document.trust_handoff.statement,
            data.aws_iam_policy_document.trust_staging_deploy.statement,
            data.aws_iam_policy_document.trust_plan.statement,
            data.aws_iam_policy_document.trust_preview_app.statement,
            ) : [
            for c in st.condition : [
              for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ]))
    error_message = "a near-miss of the merged-PR preview subject is trusted by a GitHub role"
  }

  # No other role trusts the merged-PR subject: release, handoff, staging-deploy and plan.
  assert {
    condition = !anytrue(flatten([
      for st in concat(
        data.aws_iam_policy_document.trust_release.statement,
        data.aws_iam_policy_document.trust_handoff.statement,
        data.aws_iam_policy_document.trust_staging_deploy.statement,
        data.aws_iam_policy_document.trust_plan.statement,
        data.aws_iam_policy_document.trust_preview_app.statement,
        ) : [
        for c in st.condition : [
          for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme@7/club@9:pull_request:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main"))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "the release, handoff, staging-deploy or plan role trusts the merged-PR preview subject"
  }
}

run "without_a_preview_pull_request_entry_there_is_no_merged_pull_request_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "smoke.yaml", context = "pull_request" },
    ]
  }

  assert {
    condition = !anytrue(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : [for v in c.values : strcontains(v, "refs/heads/main:job_workflow_ref") && strcontains(v, "pull_request")] if c.variable == "token.actions.githubusercontent.com:sub"]
    ]))
    error_message = "no preview.yml pull-request entry, no merged-PR subject (and no other workflow gets one)"
  }
}

# O5: no non-prod, release, handoff, staging-deploy or plan subject (the merged-PR one included) matches a prod subject, in the
# immutable shape or in the plain-name shape (a repository without forced immutability, or a reset template, would render the latter).
run "no_non_prod_subject_matches_prod_in_the_new_shape" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for v in flatten([
        for st in concat(
          data.aws_iam_policy_document.trust.statement,
          data.aws_iam_policy_document.trust_release.statement,
          data.aws_iam_policy_document.trust_handoff.statement,
          data.aws_iam_policy_document.trust_staging_deploy.statement,
          data.aws_iam_policy_document.trust_plan.statement,
          data.aws_iam_policy_document.trust_preview_app.statement,
        ) : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
        ]) : [
        for p in flatten([
          for repo in ["repo:acme@7/club@9:", "repo:acme/club:"] : concat(
            [replace(repo, "/:$/", ":environment:prod")],
            [
              for f in ["deploy.yml", "deploy-web.yml", "preview.yml"] : [
                "${repo}environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/${f}@refs/heads/main",
                "${repo}environment:prod:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/${f}@refs/heads/evil",
                "${repo}environment:prod:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/${f}@refs/pull/7/merge",
              ]
            ]
          )
        ]) : !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
      ]
    ]))
    error_message = "a non-prod, release, handoff, staging-deploy or plan subject matches a prod subject"
  }

  # The prod trust is still the one Allow for the deploy build role, with no Federated principal and no web-identity action.
  assert {
    condition = length(data.aws_iam_policy_document.trust_prod.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_prod.statement :
      st.effect == "Allow" && toset(st.actions) == toset(["sts:AssumeRole"]) && try(length(st.condition), 0) == 0 &&
      alltrue([for p in try(tolist(st.principals), []) : p.type == "AWS"])
    ])
    error_message = "the prod trust is unchanged: one AWS-principal Allow, no Federated principal, no subject"
  }

  # The ci and plan roles' own preconditions (every non-prod subject against local.prod_probe_subjects, now including the immutable
  # shape and the preview.yml probes) hold for the defaults.
  assert {
    condition     = aws_iam_role.ci.name == "zuz-github-ci" && aws_iam_role.plan.name == "zuz-github-plan"
    error_message = "the ci and plan roles pass their preconditions"
  }
}

# T-1534 SP4: the standing preview's images have their own repositories. The preview-app role pushes and reads exactly those and
# nothing of zuz-preview/*; the pull-request role (zuz-github-ci) pushes zuz-preview/* and never names a standing repository, so it
# can no longer plant a standing-<sha> image the standing deploy would trust.
run "the_preview_app_role_pushes_to_the_standing_repositories_alone" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = (
      length([for s in data.aws_iam_policy_document.preview_app.statement : s if s.sid == "EcrPreviewPush"]) == 0 &&
      toset(flatten([for s in data.aws_iam_policy_document.preview_app.statement : tolist(s.resources) if length(setintersection(toset(s.actions), toset(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"]))) > 0])) == toset(var.standing_repository_arns)
    )
    error_message = "the preview-app role's ECR push resources are exactly the standing repositories"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.preview_app.statement : !anytrue([for r in s.resources : contains(var.preview_repository_arns, r) || strcontains(r, "zuz-preview/")])
    ])
    error_message = "the preview-app role has no push or read on zuz-preview/*"
  }

  assert {
    condition = (
      toset(one([for s in data.aws_iam_policy_document.preview_app.statement : s.actions if s.sid == "EcrStandingPush"])) == toset(concat(local.ecr_push_actions, local.ecr_read_actions))
    )
    error_message = "the standing statement keeps the push and read actions the preview-app role had on the preview repositories"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.ci.statement : length(setintersection(toset(s.resources), toset(var.standing_repository_arns))) == 0
    ])
    error_message = "zuz-github-ci names no standing repository in any statement"
  }

  assert {
    condition = alltrue([
      for a in ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload"] :
      toset(flatten([for s in data.aws_iam_policy_document.ci.statement : tolist(s.resources) if contains(s.actions, a)])) == toset(var.preview_repository_arns)
    ])
    error_message = "zuz-github-ci still pushes to exactly the preview repositories"
  }
}

run "a_repository_cannot_be_both_preview_and_standing" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    standing_repository_arns = [
      "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview-standing/api",
      "arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview/api",
    ]
  }

  expect_failures = [var.standing_repository_arns]
}

run "a_standing_repository_cannot_be_a_release_repository_or_a_wildcard" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    standing_repository_arns = ["arn:aws:ecr:us-east-1:111111111111:repository/zuz/api"]
  }

  expect_failures = [var.standing_repository_arns]
}

run "the_standing_repositories_cannot_be_a_wildcard_or_empty" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    standing_repository_arns = ["arn:aws:ecr:us-east-1:111111111111:repository/zuz-preview-standing/*"]
  }

  expect_failures = [var.standing_repository_arns]
}
