# Checks for the prod pipeline guard (T-0085): modules/prod-pipeline-base's zuz-prod-pipeline-guard, a managed policy of Deny
# statements on the pipeline's resources attached to the legacy principals T-0083 lists; the refusals that keep it off the pipeline's
# own roles, the approvers, prod's deploy role and the administration paths; envs/prod-pipeline's independent check of the guard
# against the card's list, with broken guards that must fail the plan; and the inline copy on prod's zuz-deploy in envs/prod, without
# the deploy record it writes. Mock providers only: nothing reaches AWS. The guard is built with jsonencode, so the asserts read the
# real policy text.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_group" {
    defaults = { users = [] }
  }
  # T-1315: envs/prod-pipeline reads zuz-prod-pipeline-boundary (created by envs/prod); a run that wants it missing overrides the data.
  mock_data "aws_iam_policy" {
    defaults = { name = "zuz-prod-pipeline-boundary" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111", id = "zuz-prod-pipeline-artifacts-111111111111" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf" }
  }
}

# envs/prod declares these aliases; unmocked they would look for credentials.
mock_provider "aws" {
  alias = "dr"
}

mock_provider "aws" {
  alias = "ses"
}

mock_provider "aws" {
  alias = "dns"
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

variables {
  shared_region                  = "us-east-1"
  secret_admin_principal_arns    = ["arn:aws:iam::111111111111:role/owner-admin", "arn:aws:iam::111111111111:user/ops-*"]
  approver_iam_group_name        = "zuz-prod-approvers"
  codeconnections_connection_arn = "arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
}

# ---- modules/prod-pipeline-base: the guard's statements --------------------------------------------------------------------------

run "guard_denies_the_card_list_on_the_pipeline_resources_and_nothing_else" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    guarded_role_names  = ["legacy-ci", "legacy-admin"]
    guarded_user_names  = ["legacy-deployer"]
    guarded_group_names = ["legacy-admins"]
  }

  override_data {
    target = data.aws_iam_group.approvers[0]
    values = { users = [{ arn = "arn:aws:iam::111111111111:user/dana", path = "/", user_id = "AIDAEXAMPLE", user_name = "dana" }] }
  }

  assert {
    condition     = aws_iam_policy.guard.name == "zuz-prod-pipeline-guard" && aws_iam_policy.guard.policy == output.guard_policy_json
    error_message = "a managed policy named zuz-prod-pipeline-guard carries the guard document"
  }

  assert {
    condition = alltrue([for s in jsondecode(aws_iam_policy.guard.policy).Statement : (
      s.Effect == "Deny" && length(setintersection(keys(s), ["NotAction", "NotResource", "Principal", "NotPrincipal"])) == 0
    )])
    error_message = "only Deny statements, with no NotAction, NotResource or Principal"
  }

  assert {
    condition = jsonencode([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s.Sid]) == jsonencode([
      "PipelineControl", "BuildProjects", "PipelineRoles", "GuardAndApproverPolicyDetach", "GuardAndApproverPolicyVersions",
      "ApproverGroupMembership", "PipelineParameters", "DeployedRecord", "ArtifactBucket", "ArtifactKey", "ArtifactKeyAlias",
      "GitHubTokenSecret", "ExemptRoles", "ApproverAndAdminUserCredentials", "SourceConnection",
    ])
    error_message = "the guard's statements, in order"
  }

  # T-0085 review: a guarded administrator could otherwise rewrite zuz-break-glass's trust, assume it and detach the guard.
  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ExemptRoles" &&
      length(setsubtract([
        "sts:AssumeRole", "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
        "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:UpdateRole", "iam:DeleteRole",
      ], s.Action)) == 0 &&
      toset(s.Resource) == toset([
        "arn:aws:iam::111111111111:role/zuz-deploy",
        "arn:aws:iam::111111111111:role/OrganizationAccountAccessRole",
        "arn:aws:iam::111111111111:role/zuz-break-glass",
        "arn:aws:iam::111111111111:role/owner-admin",
      ])
    ]) == 1
    error_message = "the exempt roles (zuz-deploy, the organization access role, break-glass, the secret admins) cannot be assumed, passed, re-trusted or given policies by a guarded principal"
  }

  # T-0085 review: nor can a guarded principal mint credentials for an approver (read from the group) or an administrator user.
  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ApproverAndAdminUserCredentials" && s.Effect == "Deny" &&
      toset(s.Action) == toset([
        "iam:CreateAccessKey", "iam:UpdateAccessKey", "iam:CreateLoginProfile", "iam:UpdateLoginProfile", "iam:EnableMFADevice",
        "iam:DeactivateMFADevice", "iam:ResyncMFADevice", "iam:PutUserPolicy", "iam:AttachUserPolicy",
        "iam:CreateServiceSpecificCredential", "iam:UploadSSHPublicKey",
      ]) &&
      toset(s.Resource) == toset(["arn:aws:iam::111111111111:user/dana", "arn:aws:iam::111111111111:user/ops-*"])
    ]) == 1
    error_message = "no access key, password, MFA change, policy, service-specific credential or SSH key on the approver dana or the administrator users ops-*"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "PipelineControl" &&
      toset(s.Action) == toset([
        "codepipeline:PutApprovalResult", "codepipeline:UpdatePipeline", "codepipeline:DeletePipeline",
        "codepipeline:StartPipelineExecution", "codepipeline:StopPipelineExecution", "codepipeline:RetryStageExecution",
        "codepipeline:OverrideStageCondition", "codepipeline:DisableStageTransition", "codepipeline:EnableStageTransition",
        "codepipeline:RollbackStage", "codepipeline:PutActionRevision",
      ]) &&
      toset(s.Resource) == toset([
        "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release", "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*",
      ])
    ]) == 1
    error_message = "approving, editing, starting, stopping, retrying, overriding, transitions, rollback and source revisions on the pipeline, its stages and actions"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "BuildProjects" &&
      length(setsubtract(["codebuild:UpdateProject", "codebuild:DeleteProject", "codebuild:StartBuild", "codebuild:StartBuildBatch", "codebuild:RetryBuild"], s.Action)) == 0 &&
      toset(s.Resource) == toset([
        "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy",
      ])
    ]) == 1
    error_message = "updating, deleting, starting or retrying a build of the two projects"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "PipelineRoles" &&
      length(setsubtract([
        "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
        "iam:DeleteRolePolicy", "iam:DeleteRole", "iam:UpdateRole", "iam:PutRolePermissionsBoundary", "iam:TagRole",
      ], s.Action)) == 0 &&
      contains(s.Resource, "arn:aws:iam::111111111111:role/zuz-prod-pipeline*") &&
      alltrue([for r in s.Resource : startswith(r, "arn:aws:iam::111111111111:role/zuz-prod-pipeline")])
    ]) == 1
    error_message = "passing or changing any role/zuz-prod-pipeline* role, and no other role"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "GuardAndApproverPolicyDetach" &&
      toset(s.Action) == toset(["iam:DetachRolePolicy", "iam:DetachUserPolicy", "iam:DetachGroupPolicy"]) &&
      try(jsonencode(s.Condition), "") == jsonencode({ ArnEquals = { "iam:PolicyARN" = [
        "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard", "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve",
      ] } })
    ]) == 1
    error_message = "detaching the guard or the approver policy from any principal, matched by iam:PolicyARN (IAM authorizes Detach on the principal)"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "GuardAndApproverPolicyVersions" &&
      toset(s.Action) == toset(["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:SetDefaultPolicyVersion"]) &&
      toset(s.Resource) == toset(["arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard", "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"])
    ]) == 1
    error_message = "rewriting or deleting the guard or the approver policy"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ApproverGroupMembership" &&
      toset(s.Action) == toset(["iam:AddUserToGroup", "iam:RemoveUserFromGroup"]) &&
      contains(s.Resource, "arn:aws:iam::111111111111:group/zuz-prod-approvers")
    ]) == 1
    error_message = "changing the approver group's members"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "PipelineParameters" &&
      length(setsubtract(["ssm:PutParameter", "ssm:DeleteParameter", "ssm:LabelParameterVersion"], s.Action)) == 0 && contains(s.Action, "ssm:DeleteParameters") &&
      toset(s.Resource) == toset([
        "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars",
        "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint",
      ])
      ]) == 1 && length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "DeployedRecord" &&
      toset(s.Resource) == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*"]) && contains(s.Action, "ssm:PutParameter")
    ]) == 1
    error_message = "writing the two pipeline parameters (DeleteParameters too) and prod's deploy record"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ArtifactBucket" &&
      length(setsubtract(["s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutObject", "s3:DeleteObject*"], s.Action)) == 0 &&
      toset(s.Resource) == toset(["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111", "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"])
      ]) == 1 && length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ArtifactKey" &&
      toset(s.Action) == toset(["kms:PutKeyPolicy", "kms:ScheduleKeyDeletion", "kms:DisableKey"]) &&
      toset(s.Resource) == toset(["arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"])
      ]) == 1 && length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "GitHubTokenSecret" &&
      length(setsubtract(["secretsmanager:PutSecretValue", "secretsmanager:PutResourcePolicy", "secretsmanager:DeleteResourcePolicy", "secretsmanager:DeleteSecret"], s.Action)) == 0 &&
      toset(s.Resource) == toset(["arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"])
    ]) == 1
    error_message = "the artifact bucket's policy and objects, its key's policy, deletion and disabling, and the token secret's value, policy and deletion"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "SourceConnection" &&
      toset(s.Action) == toset([
        "codeconnections:UpdateConnectionInstallation", "codeconnections:DeleteConnection",
        "codestar-connections:UpdateConnectionInstallation", "codestar-connections:DeleteConnection",
      ]) &&
      toset(s.Resource) == toset([
        "arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      ])
    ]) == 1
    error_message = "changing or deleting the connection, under both service prefixes"
  }

  assert {
    condition     = length(aws_iam_policy.guard.policy) <= 6144
    error_message = "a managed policy holds at most 6,144 characters"
  }

  assert {
    condition = (
      toset([for a in aws_iam_role_policy_attachment.guard : a.role]) == toset(["legacy-ci", "legacy-admin"]) &&
      toset([for a in aws_iam_user_policy_attachment.guard : a.user]) == toset(["legacy-deployer"]) &&
      toset([for a in aws_iam_group_policy_attachment.guard : a.group]) == toset(["legacy-admins"]) &&
      alltrue([for a in concat(values(aws_iam_role_policy_attachment.guard), values(aws_iam_user_policy_attachment.guard), values(aws_iam_group_policy_attachment.guard)) : a.policy_arn == aws_iam_policy.guard.arn])
    )
    error_message = "the guard is attached to every guarded role, user and group, and to nothing else"
  }
}

run "guard_for_a_permission_set_has_no_group_statement_and_protects_only_itself" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    approver_iam_group_name        = null
    approver_permission_set_name   = "ZuzProdApprover"
    codeconnections_connection_arn = null
  }

  assert {
    condition     = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if contains(["ApproverGroupMembership", "SourceConnection"], s.Sid)]) == 0
    error_message = "no approver group and no connection yet: neither statement"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "GuardAndApproverPolicyVersions" &&
      toset(s.Resource) == toset(["arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"])
    ]) == 1
    error_message = "without the managed approver policy, the guard protects itself"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_policy.guard.policy).Statement : s if s.Sid == "ApproverAndAdminUserCredentials" &&
      toset(s.Resource) == toset(["arn:aws:iam::111111111111:user/ops-*"])
    ]) == 1
    error_message = "with a permission set there are no approver users to read; the administrator users are still protected"
  }

  assert {
    condition     = length(aws_iam_role_policy_attachment.guard) + length(aws_iam_user_policy_attachment.guard) + length(aws_iam_group_policy_attachment.guard) == 0
    error_message = "with no guarded names the guard exists but is attached nowhere (T-0083's audit reports that)"
  }
}

# ---- modules/prod-pipeline-base: who the guard is never attached to --------------------------------------------------------------

run "refuses_the_pipeline_service_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["legacy-ci", "zuz-prod-pipeline"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_the_starter_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["zuz-prod-pipeline-start"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_a_renamed_build_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    deploy_role_name   = "pipeline-deployer"
    guarded_role_names = ["pipeline-deployer"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_prod_deploy_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["zuz-deploy"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_the_organization_access_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["OrganizationAccountAccessRole"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_break_glass" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["zuz-break-glass"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_the_administrator_that_applies_this_root" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["owner-admin"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_an_administrator_user_by_pattern" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_user_names = ["ops-alice"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_an_identity_center_role" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["AWSReservedSSO_ZuzProdApprover_0123456789abcdef"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_the_approver_group" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_group_names = ["zuz-prod-approvers"]
  }
  expect_failures = [aws_iam_policy.guard]
}

run "refuses_an_approver" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_user_names = ["legacy-deployer", "dana"]
  }
  override_data {
    target = data.aws_iam_group.approvers[0]
    values = { users = [{ arn = "arn:aws:iam::111111111111:user/dana", path = "/", user_id = "AIDAEXAMPLE", user_name = "dana" }] }
  }
  expect_failures = [aws_iam_policy.guard]
}

run "accepts_legacy_names_that_merely_resemble_exempt_ones" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names  = ["zuz-prod-api-legacy", "owner-admin-old", "legacy-zuz-deploy"]
    guarded_user_names  = ["operator-bob", "dana2"]
    guarded_group_names = ["zuz-prod-approvers-old"]
  }
  override_data {
    target = data.aws_iam_group.approvers[0]
    values = { users = [{ arn = "arn:aws:iam::111111111111:user/dana", path = "/", user_id = "AIDAEXAMPLE", user_name = "dana" }] }
  }
  assert {
    condition     = length(aws_iam_role_policy_attachment.guard) == 3 && length(aws_iam_user_policy_attachment.guard) == 2 && length(aws_iam_group_policy_attachment.guard) == 1
    error_message = "exact names and anchored patterns: a similar name is still guarded"
  }
}

run "rejects_a_wildcard_or_an_arn_as_a_guarded_name" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  variables {
    guarded_role_names = ["*"]
    guarded_user_names = ["arn:aws:iam::111111111111:user/x"]
  }
  expect_failures = [var.guarded_role_names, var.guarded_user_names]
}

run "refuses_a_guard_over_the_managed_policy_size" {
  command = plan
  module {
    source = "./modules/prod-pipeline-base"
  }
  override_data {
    target = data.aws_iam_group.approvers[0]
    values = { users = [
      { arn = "arn:aws:iam::111111111111:user/approver-00-with-a-long-name", path = "/", user_id = "AIDA00", user_name = "approver-00-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-01-with-a-long-name", path = "/", user_id = "AIDA01", user_name = "approver-01-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-02-with-a-long-name", path = "/", user_id = "AIDA02", user_name = "approver-02-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-03-with-a-long-name", path = "/", user_id = "AIDA03", user_name = "approver-03-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-04-with-a-long-name", path = "/", user_id = "AIDA04", user_name = "approver-04-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-05-with-a-long-name", path = "/", user_id = "AIDA05", user_name = "approver-05-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-06-with-a-long-name", path = "/", user_id = "AIDA06", user_name = "approver-06-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-07-with-a-long-name", path = "/", user_id = "AIDA07", user_name = "approver-07-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-08-with-a-long-name", path = "/", user_id = "AIDA08", user_name = "approver-08-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-09-with-a-long-name", path = "/", user_id = "AIDA09", user_name = "approver-09-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-10-with-a-long-name", path = "/", user_id = "AIDA10", user_name = "approver-10-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-11-with-a-long-name", path = "/", user_id = "AIDA11", user_name = "approver-11-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-12-with-a-long-name", path = "/", user_id = "AIDA12", user_name = "approver-12-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-13-with-a-long-name", path = "/", user_id = "AIDA13", user_name = "approver-13-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-14-with-a-long-name", path = "/", user_id = "AIDA14", user_name = "approver-14-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-15-with-a-long-name", path = "/", user_id = "AIDA15", user_name = "approver-15-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-16-with-a-long-name", path = "/", user_id = "AIDA16", user_name = "approver-16-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-17-with-a-long-name", path = "/", user_id = "AIDA17", user_name = "approver-17-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-18-with-a-long-name", path = "/", user_id = "AIDA18", user_name = "approver-18-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-19-with-a-long-name", path = "/", user_id = "AIDA19", user_name = "approver-19-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-20-with-a-long-name", path = "/", user_id = "AIDA20", user_name = "approver-20-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-21-with-a-long-name", path = "/", user_id = "AIDA21", user_name = "approver-21-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-22-with-a-long-name", path = "/", user_id = "AIDA22", user_name = "approver-22-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-23-with-a-long-name", path = "/", user_id = "AIDA23", user_name = "approver-23-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-24-with-a-long-name", path = "/", user_id = "AIDA24", user_name = "approver-24-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-25-with-a-long-name", path = "/", user_id = "AIDA25", user_name = "approver-25-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-26-with-a-long-name", path = "/", user_id = "AIDA26", user_name = "approver-26-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-27-with-a-long-name", path = "/", user_id = "AIDA27", user_name = "approver-27-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-28-with-a-long-name", path = "/", user_id = "AIDA28", user_name = "approver-28-with-a-long-name" },
      { arn = "arn:aws:iam::111111111111:user/approver-29-with-a-long-name", path = "/", user_id = "AIDA29", user_name = "approver-29-with-a-long-name" },
    ] }
  }
  expect_failures = [aws_iam_policy.guard]
}

# ---- envs/prod-pipeline: the guard checked against the card's list, and broken guards fail ---------------------------------------

# The runs below feed the root a literal guard document through override_module (override values must be literals): the module's
# own document as rendered by the first run above (with the approver dana), then broken copies, each changing one thing. Each broken
# copy must fail the plan; the control run checks that the literal still equals the real document.

# Control: the module's own document, fed back through the same override, passes, and equals what the first run renders (so these copies cannot drift from the real document).
run "root_accepts_the_module_document_through_the_override" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  assert {
    condition     = data.aws_iam_policy.pipeline_boundary.arn == "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-boundary"
    error_message = "T-1315: the root reads zuz-prod-pipeline-boundary by the ARN composed from the partition, the prod account and the name (the module bounds its roles with it: prod-pipeline-iam.tftest.hcl)"
  }

  assert {
    condition     = output.guard_policy_arn == "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
    error_message = "the unchanged document passes the root's check"
  }

  assert {
    condition     = jsondecode(output.guard_policy_json) == jsondecode(run.guard_denies_the_card_list_on_the_pipeline_resources_and_nothing_else.guard_policy_json)
    error_message = "the literal documents in this file have drifted from what the module renders: regenerate them from the first run's guard_policy_json"
  }
}

# T-1315: the roles are bounded by zuz-prod-pipeline-boundary, which envs/prod creates first. A mock that returns no such policy stands for a plan
# before that apply; the postcondition fails with a message naming the fix.
run "root_refuses_to_plan_before_envs_prod_has_created_the_pipeline_boundary" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  # The mock returns no such policy (a plan before envs/prod has been applied: the real provider would fail the read).
  override_data {
    target = data.aws_iam_policy.pipeline_boundary
    values = { name = "", arn = "" }
  }
  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [data.aws_iam_policy.pipeline_boundary]
}

# Broken: PutApprovalResult dropped.
run "root_refuses_a_guard_that_lets_anyone_approve" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: one statement turned into an Allow (it would grant artifact writes to every guarded principal).
run "root_refuses_a_guard_that_allows" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Allow\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: the deploy record left out (zuz-deploy's inline copy used as the managed guard).
run "root_refuses_a_guard_without_the_deploy_record" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: the pipeline's name misspelt, so the deny names a pipeline that does not exist.
run "root_refuses_a_guard_on_another_pipeline" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-releases\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-releases/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: the detach statement without its iam:PolicyARN condition, which would stop every guarded principal detaching any policy from anything.
run "root_refuses_a_guard_that_denies_every_detach" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: a bare * resource in the key statement, which would deny key administration account-wide.
run "root_refuses_a_guard_on_every_resource" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"*\",\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: Action written as NotAction, a deny of every other action (a lockout).
run "root_refuses_a_guard_with_not_action" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\",\"NotAction\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"]},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: sts:AssumeRole dropped from the exempt roles (a guarded administrator could rewrite break-glass's trust and become it).
run "root_refuses_a_guard_that_lets_break_glass_be_assumed" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\",\"iam:CreateServiceSpecificCredential\",\"iam:UploadSSHPublicKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken: the approver and administrator user statement left out (a guarded principal could mint an approver's access key).
run "root_refuses_a_guard_without_the_approver_credentials" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Broken (T-1300): the approver statement is there but lacks iam:CreateServiceSpecificCredential and iam:UploadSSHPublicKey (a guarded
# principal could add a CodeCommit/Bedrock key or an SSH key to an approver). Equal to the control document except for those two actions.
run "root_refuses_a_guard_without_the_service_credential_actions" {
  command = plan

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_module {
    target = module.base
    outputs = {
      pipeline_role_arns = {
        pipeline = "arn:aws:iam::111111111111:role/zuz-prod-pipeline"
        verify   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"
        deploy   = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy"
      }
      pipeline_arn                 = "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"
      project_arns                 = ["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"]
      artifact_bucket_arn          = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
      kms_key_arn                  = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
      github_token_secret_arn      = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
      terraform_vars_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
      pager_endpoint_parameter_arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
      guard_policy_arn             = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
      approver_policy_arn          = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
      approver_user_arns           = ["arn:aws:iam::111111111111:user/dana"]
      guard_policy_json            = "{\"Statement\":[{\"Action\":[\"codepipeline:PutApprovalResult\",\"codepipeline:UpdatePipeline\",\"codepipeline:DeletePipeline\",\"codepipeline:StartPipelineExecution\",\"codepipeline:StopPipelineExecution\",\"codepipeline:RetryStageExecution\",\"codepipeline:OverrideStageCondition\",\"codepipeline:DisableStageTransition\",\"codepipeline:EnableStageTransition\",\"codepipeline:RollbackStage\",\"codepipeline:PutActionRevision\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release\",\"arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*\"],\"Sid\":\"PipelineControl\"},{\"Action\":[\"codebuild:UpdateProject\",\"codebuild:DeleteProject\",\"codebuild:StartBuild\",\"codebuild:StartBuildBatch\",\"codebuild:RetryBuild\",\"codebuild:RetryBuildBatch\",\"codebuild:StopBuild\",\"codebuild:StopBuildBatch\",\"codebuild:CreateWebhook\",\"codebuild:UpdateWebhook\",\"codebuild:PutResourcePolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify\",\"arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy\"],\"Sid\":\"BuildProjects\"},{\"Action\":[\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:DeleteRole\",\"iam:UpdateRole\",\"iam:PutRolePermissionsBoundary\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-prod-pipeline*\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy\",\"arn:aws:iam::111111111111:role/zuz-prod-pipeline-start\"],\"Sid\":\"PipelineRoles\"},{\"Action\":[\"iam:DetachRolePolicy\",\"iam:DetachUserPolicy\",\"iam:DetachGroupPolicy\"],\"Condition\":{\"ArnEquals\":{\"iam:PolicyARN\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"]}},\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/*\",\"arn:aws:iam::111111111111:user/*\",\"arn:aws:iam::111111111111:group/*\"],\"Sid\":\"GuardAndApproverPolicyDetach\"},{\"Action\":[\"iam:CreatePolicyVersion\",\"iam:DeletePolicy\",\"iam:SetDefaultPolicyVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard\",\"arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve\"],\"Sid\":\"GuardAndApproverPolicyVersions\"},{\"Action\":[\"iam:AddUserToGroup\",\"iam:RemoveUserFromGroup\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:group/zuz-prod-approvers\",\"arn:aws:iam::111111111111:group/*/zuz-prod-approvers\"],\"Sid\":\"ApproverGroupMembership\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars\",\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint\"],\"Sid\":\"PipelineParameters\"},{\"Action\":[\"ssm:PutParameter\",\"ssm:DeleteParameter\",\"ssm:DeleteParameters\",\"ssm:LabelParameterVersion\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/deployed-*\"],\"Sid\":\"DeployedRecord\"},{\"Action\":[\"s3:PutBucketPolicy\",\"s3:DeleteBucketPolicy\",\"s3:PutObject\",\"s3:DeleteObject*\",\"s3:PutBucketVersioning\",\"s3:PutLifecycleConfiguration\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111\",\"arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*\"],\"Sid\":\"ArtifactBucket\"},{\"Action\":[\"kms:PutKeyPolicy\",\"kms:ScheduleKeyDeletion\",\"kms:DisableKey\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001\"],\"Sid\":\"ArtifactKey\"},{\"Action\":[\"kms:DeleteAlias\",\"kms:UpdateAlias\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts\"],\"Sid\":\"ArtifactKeyAlias\"},{\"Action\":[\"secretsmanager:PutSecretValue\",\"secretsmanager:UpdateSecret\",\"secretsmanager:PutResourcePolicy\",\"secretsmanager:DeleteResourcePolicy\",\"secretsmanager:DeleteSecret\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf\"],\"Sid\":\"GitHubTokenSecret\"},{\"Action\":[\"sts:AssumeRole\",\"iam:PassRole\",\"iam:UpdateAssumeRolePolicy\",\"iam:PutRolePolicy\",\"iam:AttachRolePolicy\",\"iam:DetachRolePolicy\",\"iam:DeleteRolePolicy\",\"iam:PutRolePermissionsBoundary\",\"iam:DeleteRolePermissionsBoundary\",\"iam:UpdateRole\",\"iam:DeleteRole\",\"iam:TagRole\",\"iam:UntagRole\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:role/zuz-deploy\",\"arn:aws:iam::111111111111:role/OrganizationAccountAccessRole\",\"arn:aws:iam::111111111111:role/zuz-break-glass\",\"arn:aws:iam::111111111111:role/owner-admin\"],\"Sid\":\"ExemptRoles\"},{\"Action\":[\"iam:CreateAccessKey\",\"iam:UpdateAccessKey\",\"iam:CreateLoginProfile\",\"iam:UpdateLoginProfile\",\"iam:EnableMFADevice\",\"iam:DeactivateMFADevice\",\"iam:ResyncMFADevice\",\"iam:PutUserPolicy\",\"iam:AttachUserPolicy\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:iam::111111111111:user/dana\",\"arn:aws:iam::111111111111:user/ops-*\"],\"Sid\":\"ApproverAndAdminUserCredentials\"},{\"Action\":[\"codeconnections:UpdateConnectionInstallation\",\"codeconnections:DeleteConnection\",\"codestar-connections:UpdateConnectionInstallation\",\"codestar-connections:DeleteConnection\"],\"Effect\":\"Deny\",\"Resource\":[\"arn:aws:codeconnections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\",\"arn:aws:codestar-connections:us-east-1:111111111111:connection/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\"],\"Sid\":\"SourceConnection\"}],\"Version\":\"2012-10-17\"}"
    }
  }

  expect_failures = [output.guard_policy_arn]
}

# Last: the real plan of the root, without overrides (an applied root state before an override_module run crashes Terraform 1.9).
run "root_accepts_the_guard" {
  command = apply

  module {
    source = "./envs/prod-pipeline"
  }

  variables {
    prod_account_id    = "111111111111"
    region             = "us-east-1"
    shared_account_id  = "222222222222"
    guarded_role_names = ["legacy-ci"]
  }

  override_resource {
    target = module.base.aws_iam_policy.approver
    values = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.terraform_vars
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars" }
  }
  override_resource {
    target = module.base.aws_ssm_parameter.pager_endpoint
    values = { arn = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.pipeline
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.verify
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify" }
  }
  override_resource {
    target = module.pipeline.aws_iam_role.deploy
    values = { arn = "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy" }
  }

  override_data {
    target = module.base.data.aws_iam_group.approvers[0]
    values = { users = [{ arn = "arn:aws:iam::111111111111:user/dana", path = "/", user_id = "AIDAEXAMPLE", user_name = "dana" }] }
  }

  assert {
    condition     = output.guard_policy_arn == "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard"
    error_message = "the root outputs the guard, and its check passes on the module's document"
  }

  assert {
    condition     = jsonencode(module.base.guarded.role_names) == jsonencode(["legacy-ci"])
    error_message = "the root passes the guarded names to the module"
  }
}

# ---- envs/prod: the same deny inline on zuz-deploy, without the deploy record it writes -------------------------------------------

run "prod_deploy_role_carries_the_guard_without_the_deploy_record" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id              = "111111111111"
    region                  = "us-east-1"
    shared_account_id       = "222222222222"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "sha-abc123abc123"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [aws_iam_role_policy.deploy_pipeline_guard]
  }

  assert {
    condition     = aws_iam_role_policy.deploy_pipeline_guard.name == "zuz-prod-pipeline-guard" && aws_iam_role.deploy.name == "zuz-deploy"
    error_message = "an inline policy named zuz-prod-pipeline-guard beside zuz-deploy (its role is aws_iam_role.deploy.id, known only after apply)"
  }

  # The module's statements, but DeployedRecord: same Sids in the same order, and the same actions under each.
  assert {
    condition = toset([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s.Sid]) == setunion(["AdministrationRoles"], [
      for s in jsondecode(run.guard_denies_the_card_list_on_the_pipeline_resources_and_nothing_else.guard_policy_json).Statement : s.Sid
      if !contains(["DeployedRecord", "ExemptRoles", "ApproverAndAdminUserCredentials"], s.Sid)
    ])
    error_message = "the guard's statements without DeployedRecord (this role writes it), ExemptRoles (it manages zuz-break-glass and its own role in this root) and the user statement (it has no user rights), plus AdministrationRoles"
  }

  assert {
    condition = alltrue([for m in jsondecode(run.guard_denies_the_card_list_on_the_pipeline_resources_and_nothing_else.guard_policy_json).Statement : (
      contains(["DeployedRecord", "ExemptRoles", "ApproverAndAdminUserCredentials"], m.Sid) || anytrue([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s.Sid == m.Sid && toset(s.Action) == toset(m.Action) && s.Effect == "Deny"])
    )])
    error_message = "every statement denies exactly the module's actions"
  }

  assert {
    condition = alltrue(flatten([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : [
      for r in s.Resource : !strcontains(r, "deployed") && r != "*" && startswith(r, "arn:aws:")
    ]]))
    error_message = "nothing on /zuz/prod/deployed-*, which this role writes after each deploy; no bare *"
  }

  assert {
    condition = alltrue([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : (
      length(setintersection(keys(s), ["NotAction", "NotResource", "Principal", "NotPrincipal"])) == 0
    )])
    error_message = "no NotAction, NotResource or Principal"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "PipelineControl" && toset(s.Resource) == toset(["arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release", "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/*"])
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "PipelineRoles" && toset(s.Resource) == toset(["arn:aws:iam::111111111111:role/zuz-prod-pipeline*"])
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "PipelineParameters" && toset(s.Resource) == toset([
        "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars",
        "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint",
      ])
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "ArtifactBucket" && toset(s.Resource) == toset(["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111", "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"])
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "BuildProjects" && toset(s.Resource) == toset(["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"])
    )]) == 1
    error_message = "the pipeline, projects, roles, parameters and bucket composed from the same names as the module"
  }

  # The key and secret ids are not knowable from envs/prod: the key by its alias (which ArtifactKeyAlias holds), the secret by name.
  assert {
    condition = length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "ArtifactKey" && toset(s.Resource) == toset(["arn:aws:kms:us-east-1:111111111111:key/*"]) &&
      try(jsonencode(s.Condition), "") == jsonencode({ "ForAnyValue:StringEquals" = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"] } })
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "ArtifactKeyAlias" && toset(s.Resource) == toset(["arn:aws:kms:us-east-1:111111111111:alias/zuz-prod-pipeline-artifacts"])
      )]) == 1 && length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "GitHubTokenSecret" && toset(s.Resource) == toset(["arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-??????"])
    )]) == 1
    error_message = "the key matched by its alias, the alias held, the secret matched by name and suffix"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "GuardAndApproverPolicyDetach" && try(jsonencode(s.Condition), "") == jsonencode({ ArnEquals = { "iam:PolicyARN" = [
        "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard", "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve",
      ] } })
    )]) == 1
    error_message = "detaching the guard or the approver policy is denied, and only those"
  }

  assert {
    condition = length([for s in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : s if(
      s.Sid == "AdministrationRoles" && toset(s.Action) == toset(["sts:AssumeRole"]) &&
      toset(s.Resource) == toset(["arn:aws:iam::111111111111:role/zuz-break-glass", "arn:aws:iam::111111111111:role/OrganizationAccountAccessRole"])
    )]) == 1
    error_message = "zuz-deploy may never assume break-glass or the organization's access role (T-0085 review)"
  }

  assert {
    condition     = length(aws_iam_role_policy.deploy_pipeline_guard.policy) <= 8192
    error_message = "a role's inline policies hold at most 10,240 characters together; zuz-iam-scope beside this one is under 2,048"
  }
}
