# Checks for prod's self-deny (T-1326): zuz-iam-scope (data.aws_iam_policy_document.deploy_iam in envs/prod) denies zuz-deploy any change to,
# pass of or session on itself and zuz-break-glass, and the attachment of an AWS administrator policy to any zuz-* role, while the
# reads Terraform's refresh needs and the unchanged Allow statements stay. The two names are compared with guard.sh's own list (T-1302), so
# the plan tripwire and the control cannot drift. Mock providers only: nothing reaches AWS.
# Not covered: attachments made inside modules (their resources are not visible from the root; no module outputs a policy ARN).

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

run "prod_deploy_role_cannot_change_pass_or_assume_itself_or_break_glass" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      aws_iam_role_policy.deploy_iam, aws_iam_role_policy_attachment.deploy_power_user, aws_iam_role_policy_attachment.break_glass,
      aws_iam_role_policy_attachment.backup,
    ]
  }

  # guard.sh's guarded_roles=(...) is the one list of the two names.
  assert {
    condition     = toset(split(" ", regex("guarded_roles=\\(([^)]*)\\)", file("modules/prod-pipeline/scripts/guard.sh"))[0])) == toset([aws_iam_role.deploy.name, aws_iam_role.break_glass[0].name])
    error_message = "guard.sh guards exactly the two roles this root creates, zuz-deploy and zuz-break-glass"
  }

  assert {
    condition = one([for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyGuardedRoles"]).effect == "Deny" && toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"])) == toset([
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRole",
      "iam:UpdateRole", "iam:UpdateRoleDescription", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:TagRole",
      "iam:UntagRole", "iam:PassRole",
    ])
    error_message = "DenyGuardedRoles denies exactly the IAM writes on a role plus iam:PassRole"
  }

  assert {
    condition = alltrue([for sid in ["DenyGuardedRoles", "DenyGuardedRoleSessions"] : (
      toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == sid])) == toset([
        for n in split(" ", regex("guarded_roles=\\(([^)]*)\\)", file("modules/prod-pipeline/scripts/guard.sh"))[0]) : "arn:aws:iam::111111111111:role/${n}"
      ]) && length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == sid])) == 0
    )])
    error_message = "both statements are unconditional, on exactly guard.sh's two roles of var.account_id"
  }

  assert {
    condition     = one([for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyGuardedRoleSessions"]).effect == "Deny" && toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoleSessions"])) == toset(["sts:AssumeRole", "sts:TagSession"])
    error_message = "DenyGuardedRoleSessions denies sts:AssumeRole and sts:TagSession"
  }

  assert {
    condition     = one([for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyAdminPolicies"]).effect == "Deny" && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyAdminPolicies"]) == toset(["iam:AttachRolePolicy"]) && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyAdminPolicies"]) == toset(["arn:aws:iam::111111111111:role/zuz-*"])
    error_message = "DenyAdminPolicies denies only iam:AttachRolePolicy, on role/zuz-* of var.account_id"
  }

  assert {
    condition = length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyAdminPolicies"])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyAdminPolicies"]) : (
        c.test == "ArnEquals" && c.variable == "iam:PolicyARN" && toset(c.values) == toset([
          "arn:aws:iam::aws:policy/AdministratorAccess", "arn:aws:iam::aws:policy/IAMFullAccess", "arn:aws:iam::aws:policy/PowerUserAccess",
        ])
      )
    ])
    error_message = "ArnEquals on iam:PolicyARN, exactly the three AWS administrator policies"
  }

  # Terraform's refresh of the roles it manages still works.
  assert {
    condition = alltrue([for a in ["iam:GetRole", "iam:GetRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"] : length([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.effect == "Deny" && anytrue([for p in s.actions : p == a || (endswith(p, "*") && startswith(a, trimsuffix(p, "*")))])
    ]) == 0])
    error_message = "no Deny statement matches the reads the refresh needs"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.deploy_iam.statement : s.sid]) == toset(["ManageZuzRoles", "ManageSamlProvider", "ServiceLinkedRoles", "DenyGuardedRoles", "DenyGuardedRoleSessions", "DenyBreakGlassAlarm", "DenyAdminPolicies"]) && toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "ManageZuzRoles"])) == toset(["arn:aws:iam::111111111111:role/zuz-*"]) && contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "ManageZuzRoles"]), "iam:AttachRolePolicy") && contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "ManageZuzRoles"]), "iam:PassRole")
    error_message = "the three Allow statements stay (ManageZuzRoles still attaches and passes on zuz-*); only the Denies are new (T-1297 adds DenyBreakGlassAlarm)"
  }

  assert {
    condition     = toset([for sid in ["ManageSamlProvider", "ServiceLinkedRoles"] : coalesce(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == sid]), "Allow")]) == toset(["Allow"])
    error_message = "ManageSamlProvider and ServiceLinkedRoles are Allow, unchanged"
  }

  assert {
    condition     = length([for k, a in aws_iam_role_policy_attachment.backup : k if strcontains(a.policy_arn, "policy/AdministratorAccess") || strcontains(a.policy_arn, "policy/IAMFullAccess") || strcontains(a.policy_arn, "policy/PowerUserAccess")]) == 0 && aws_iam_role_policy_attachment.deploy_power_user.policy_arn == "arn:aws:iam::aws:policy/PowerUserAccess" && aws_iam_role_policy_attachment.deploy_power_user.role == "zuz-deploy" && aws_iam_role_policy_attachment.break_glass[0].policy_arn == "arn:aws:iam::aws:policy/AdministratorAccess" && aws_iam_role_policy_attachment.break_glass[0].role == "zuz-break-glass"
    error_message = "the root attaches PowerUserAccess only to zuz-deploy and AdministratorAccess only to zuz-break-glass, both guarded"
  }

  # No Terraform source of envs/prod or any module names an AWS administrator policy, apart from these three code lines (comments
  # are skipped). Module attachments are not visible from a root plan, so the source is scanned. A module attaching
  # AdministratorAccess to zuz-api-task adds a line in modules/ and fails this.
  #   envs/prod/main.tf: deploy_power_user (PowerUserAccess on zuz-deploy, guarded), DenyAdminPolicies' own condition values,
  #   break_glass (AdministratorAccess on zuz-break-glass, guarded).
  assert {
    condition = aws_iam_role.deploy.name == "zuz-deploy" && length([
      for f in setunion(
        [for p in fileset("envs/prod", "**/*.tf") : "envs/prod/${p}"],
        [for p in fileset("modules", "**/*.tf") : "modules/${p}"],
        ) : f if length([
          for l in split("\n", file(f)) : l if !startswith(trimspace(l), "#") && can(regex("AdministratorAccess|IAMFullAccess|PowerUserAccess", l))
      ]) != (f == "envs/prod/main.tf" ? 3 : 0)
    ]) == 0
    error_message = "only envs/prod/main.tf names an AWS administrator policy in code, on exactly three lines: deploy_power_user, DenyAdminPolicies' values and break_glass"
  }
}
