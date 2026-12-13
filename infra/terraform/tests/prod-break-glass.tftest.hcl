# Checks for prod's break-glass trust (T-1297). AWS documents that federated (Identity Center) sessions carry no aws:MultiFactorAuthPresent,
# so the trust does not ask for it: club-shared's account root is the principal, narrowed by ArnLike on aws:PrincipalArn to the permission-set role patterns, requires a break-glass-* session
# name, keeps sessions at one hour, and every AssumeRole of zuz-break-glass pages. A principal inside the prod account is refused at plan
# time. Mock providers only: nothing reaches AWS.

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

run "trust_names_the_shared_root_and_the_permission_set_patterns" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ZuzAdmin_????????????????"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, aws_cloudwatch_event_rule.access_role_assumed, aws_cloudwatch_event_target.access_role_assumed,
      data.aws_iam_policy_document.deploy_iam,
    ]
  }

  assert {
    condition     = length(data.aws_iam_policy_document.break_glass_trust[0].statement) == 1 && coalesce(one(data.aws_iam_policy_document.break_glass_trust[0].statement).effect, "Allow") == "Allow" && toset(one(data.aws_iam_policy_document.break_glass_trust[0].statement).actions) == toset(["sts:AssumeRole"])
    error_message = "the trust is one Allow of sts:AssumeRole"
  }

  assert {
    condition     = toset([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c.variable]) == toset(["aws:PrincipalArn", "sts:RoleSessionName"])
    error_message = "the trust keeps no aws:MultiFactorAuthPresent (an Identity Center session never carries it) and conditions on the principal ARN and the session name alone"
  }

  assert {
    condition     = one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "aws:PrincipalArn"]).test == "ArnLike" && toset(one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "aws:PrincipalArn"]).values) == toset(var.break_glass_principal_arns)
    error_message = "aws:PrincipalArn is ArnLike on exactly the patterns of var.break_glass_principal_arns"
  }

  assert {
    condition     = one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "sts:RoleSessionName"]).test == "StringLike" && toset(one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "sts:RoleSessionName"]).values) == toset(["break-glass-*"])
    error_message = "the session name must match break-glass-*"
  }

  assert {
    condition     = one(one(data.aws_iam_policy_document.break_glass_trust[0].statement).principals).type == "AWS" && one(one(data.aws_iam_policy_document.break_glass_trust[0].statement).principals).identifiers == toset(["arn:aws:iam::${var.shared_account_id}:root"])
    error_message = "the principal is club-shared's account root, composed from shared_account_id"
  }

  assert {
    condition     = aws_iam_role.break_glass[0].max_session_duration <= 3600
    error_message = "a break-glass session is one hour at most"
  }

  assert {
    condition     = aws_cloudwatch_event_rule.break_glass_assumed[0].state == "ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS"
    error_message = "sts:AssumeRole is a read-only management event: EventBridge delivers it only to a rule in this state"
  }

  assert {
    condition = (
      jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).detail.eventSource == ["sts.amazonaws.com"] &&
      jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).detail.eventName == ["AssumeRole"] &&
      jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).detail.requestParameters.roleArn == ["arn:aws:iam::${var.account_id}:role/zuz-break-glass"] &&
      jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).source == ["aws.sts"]
    )
    error_message = "the rule matches every sts.amazonaws.com AssumeRole of zuz-break-glass's ARN"
  }

  # T-1311: OrganizationAccountAccessRole (created by envs/prod-access) pages the same way, to the same pages topic.
  assert {
    condition = (
      aws_cloudwatch_event_rule.access_role_assumed.state == "ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS" &&
      jsondecode(aws_cloudwatch_event_rule.access_role_assumed.event_pattern).source == ["aws.sts"] &&
      jsondecode(aws_cloudwatch_event_rule.access_role_assumed.event_pattern).detail.eventSource == ["sts.amazonaws.com"] &&
      jsondecode(aws_cloudwatch_event_rule.access_role_assumed.event_pattern).detail.eventName == ["AssumeRole"] &&
      jsondecode(aws_cloudwatch_event_rule.access_role_assumed.event_pattern).detail.requestParameters.roleArn == ["arn:aws:iam::${var.account_id}:role/OrganizationAccountAccessRole"] &&
      can(regex("resource \"aws_cloudwatch_event_target\" \"access_role_assumed\" \\{[^}]*\\n[ \\t]*arn[ \\t]*=[ \\t]*module\\.alarms\\.pages_topic_arn\\n", file("envs/prod/main.tf"))) &&
      aws_cloudwatch_event_target.access_role_assumed.target_id == "pages"
    )
    error_message = "every AssumeRole of OrganizationAccountAccessRole pages through the alarms module's pages topic (rule in the CloudTrail-management-events state)"
  }

  # The target's ARN is a module output unknown at plan: read it from the source with comment lines out, inside the target's own block.
  assert {
    condition     = can(regex("resource \"aws_cloudwatch_event_target\" \"break_glass_assumed\" \\{[^}]*\\n[ \\t]*arn[ \\t]*=[ \\t]*module\\.alarms\\.pages_topic_arn\\n", file("envs/prod/main.tf"))) && aws_cloudwatch_event_target.break_glass_assumed[0].target_id == "pages"
    error_message = "the alarm pages through the alarms module's pages topic"
  }

  assert {
    condition = (
      one([for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyBreakGlassAlarm"]).effect == "Deny" &&
      toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyBreakGlassAlarm"])) == toset(["events:DeleteRule", "events:DisableRule", "events:PutRule", "events:RemoveTargets", "events:PutTargets"]) &&
      toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyBreakGlassAlarm"])) == toset(["arn:aws:events:${var.region}:${var.account_id}:rule/${aws_cloudwatch_event_rule.break_glass_assumed[0].name}", "arn:aws:events:${var.region}:${var.account_id}:rule/${aws_cloudwatch_event_rule.access_role_assumed.name}"])
    )
    error_message = "zuz-deploy is denied changing the break-glass and access-role alarm rules and their targets"
  }
}

run "principal_in_var_account_id_is_refused_when_the_caller_identity_differs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "444444444444" }
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "111111111111"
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_not_in_prod, terraform_data.shared_account_differs]
}

run "principal_in_the_caller_identity_account_is_refused_when_account_id_differs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "444444444444" }
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::444444444444:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "444444444444"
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_not_in_prod]
}

run "principal_that_is_another_account_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::555555555555:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "principal_that_is_a_role_outside_the_sso_path_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/owner-admin"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "principal_that_is_a_user_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:user/alice"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "principal_that_is_a_bare_wildcard_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["*"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "principal_that_is_an_sso_path_without_the_permission_set_name_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/Other_role"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

# T-1379: a trailing _* also matches ZuzAdmin_X_<id>, a different permission set whose name starts with ZuzAdmin_; the id is 16 ? (or 16 hex).
run "pattern_ending_in_a_star_id_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ZuzAdmin_*"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "pattern_naming_every_permission_set_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_*"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "pattern_with_a_star_inside_the_set_name_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_Zuz*Admin_????????????????"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "pattern_with_no_set_name_before_the_id_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO__????????????????"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals_are_sso_roles]
}

run "named_sets_with_and_without_a_region_segment_are_accepted" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef", "arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/eu-west-1/AWSReservedSSO_ZuzAdmin_????????????????", "arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ZuzBreakGlass_????????????????"]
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  assert {
    condition     = length(aws_iam_role.break_glass) == 1
    error_message = "a named permission set, with or without a region segment, is accepted"
  }
}

run "empty_list_creates_no_role" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = []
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
      terraform_data.shared_account_differs, terraform_data.break_glass_principals_not_in_prod, terraform_data.break_glass_principals_are_sso_roles, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed, data.aws_iam_policy_document.deploy_iam,
    ]
  }

  assert {
    condition     = length(aws_iam_role.break_glass) == 0 && length(aws_cloudwatch_event_rule.break_glass_assumed) == 0 && length(aws_cloudwatch_event_target.break_glass_assumed) == 0
    error_message = "no principals, no role and no alarm"
  }
}
