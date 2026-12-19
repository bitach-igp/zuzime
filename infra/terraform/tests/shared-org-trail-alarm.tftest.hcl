# T-1380 (design B): the organization trail's log group (/zuz/org-cloudtrail, multi-region, so it carries sts:AssumeRole from every region and
# the global endpoint) has a metric filter and an alarm for each of prod's zuz-break-glass and OrganizationAccountAccessRole, and the alarms page
# through a topic of their own in club-shared (zuz-shared-pages), whose policy lets only CloudWatch in this account publish and whose one
# subscription is the pager endpoint variable. The prod EventBridge rules stay. Mock providers only: nothing reaches AWS.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  # arn: envs/shared's module.ecr reads the caller's issuing role through aws_iam_session_context, which validates it (T-0086).
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  # ARNs are validated at plan time, so they must look real.
  mock_data "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuzime-tfstate" }
  }
  mock_data "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:111111111111:table/zuzime-tfstate-lock" }
  }
  mock_data "aws_kms_alias" {
    defaults = { target_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api" }
  }
  mock_resource "aws_route53_zone" {
    defaults = { arn = "arn:aws:route53:::hostedzone/Z000000000000" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000004" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:111111111111:log-group:/zuz/org-cloudtrail" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:us-east-1:111111111111:zuz-shared-pages" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
}

override_resource {
  target = aws_organizations_organization.this
  values = { id = "o-test000000", roots = [{ id = "r-test", arn = "arn:aws:organizations::111111111111:root/o-test000000/r-test", name = "Root", policy_types = [] }] }
}

override_resource {
  target = aws_organizations_account.member["staging"]
  values = { id = "444444444444" }
}

variables {
  shared_account_id         = "111111111111"
  github_repository         = "acme/club"
  github_repository_subject = "acme@7/club@9"
  dmarc_report_address      = "dmarc@zuz.test"
  root_domain               = "zuz.test"
  prod_account_id           = "555555555555"
  pager_endpoint            = "https://pager.example.test/events"
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
  }
}

# The organization and staging are applied alone first (against the mocks), so their ids are known to the plans below, as a real
# organization's are after its first apply.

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
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000002" }
  }
  mock_resource "aws_backup_vault" {
    defaults = { arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked" }
  }
}

override_resource {
  target = aws_organizations_account.member["extra"]
  values = { id = "666666666666" }
}


run "org_trail_alarms_cover_both_roles" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = aws_cloudwatch_log_metric_filter.break_glass_assumed.log_group_name == "/zuz/org-cloudtrail" && aws_cloudwatch_log_metric_filter.access_role_assumed.log_group_name == "/zuz/org-cloudtrail"
    error_message = "both metric filters read the organization trail's log group"
  }

  assert {
    condition = alltrue([
      for p in [
        aws_cloudwatch_log_metric_filter.break_glass_assumed.pattern,
        aws_cloudwatch_log_metric_filter.access_role_assumed.pattern,
      ] : strcontains(p, "$.eventSource = \"sts.amazonaws.com\"") && strcontains(p, "$.eventName = \"AssumeRole\"")
    ])
    error_message = "each pattern names the STS event source and the AssumeRole event name"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_log_metric_filter.break_glass_assumed.pattern, "$.requestParameters.roleArn = \"arn:aws:iam::555555555555:role/zuz-break-glass\"")
    error_message = "the break-glass pattern names the exact role ARN in var.prod_account_id"
  }

  assert {
    condition     = strcontains(aws_cloudwatch_log_metric_filter.access_role_assumed.pattern, "$.requestParameters.roleArn = \"arn:aws:iam::555555555555:role/OrganizationAccountAccessRole\"")
    error_message = "the access-role pattern names the exact role ARN in var.prod_account_id"
  }

  assert {
    condition     = aws_cloudwatch_log_metric_filter.break_glass_assumed.metric_transformation[0].namespace == "ZuzAudit" && aws_cloudwatch_log_metric_filter.access_role_assumed.metric_transformation[0].namespace == "ZuzAudit" && aws_cloudwatch_log_metric_filter.break_glass_assumed.metric_transformation[0].name != aws_cloudwatch_log_metric_filter.access_role_assumed.metric_transformation[0].name
    error_message = "two distinct metrics in the ZuzAudit namespace"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.break_glass_assumed.metric_name == aws_cloudwatch_log_metric_filter.break_glass_assumed.metric_transformation[0].name &&
      aws_cloudwatch_metric_alarm.access_role_assumed.metric_name == aws_cloudwatch_log_metric_filter.access_role_assumed.metric_transformation[0].name &&
      aws_cloudwatch_metric_alarm.break_glass_assumed.namespace == "ZuzAudit" &&
      aws_cloudwatch_metric_alarm.access_role_assumed.namespace == "ZuzAudit"
    )
    error_message = "each alarm watches its own filter's metric"
  }

  assert {
    condition = alltrue([
      for a in [aws_cloudwatch_metric_alarm.break_glass_assumed, aws_cloudwatch_metric_alarm.access_role_assumed] :
      a.threshold == 1 && a.evaluation_periods == 1 && a.treat_missing_data == "notBreaching" && a.comparison_operator == "GreaterThanOrEqualToThreshold" && a.statistic == "Sum"
    ])
    error_message = "threshold 1 in one period, missing data is not a breach"
  }
}

run "shared_pages_topic_policy_and_subscription" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = aws_sns_topic.shared_pages.name == "zuz-shared-pages"
    error_message = "the topic is zuz-shared-pages"
  }

  assert {
    condition = length(data.aws_iam_policy_document.shared_pages.statement) == 1 && alltrue([
      for st in data.aws_iam_policy_document.shared_pages.statement :
      toset(st.actions) == toset(["sns:Publish"]) &&
      toset(flatten([for p in st.principals : p.identifiers])) == toset(["cloudwatch.amazonaws.com"]) &&
      length([for c in st.condition : c if c.variable == "aws:SourceAccount" && c.test == "StringEquals" && toset(c.values) == toset(["111111111111"])]) == 1
    ])
    error_message = "the topic policy allows sns:Publish to cloudwatch.amazonaws.com alone, from the shared account alone"
  }

  assert {
    condition     = aws_kms_key.shared_pages.enable_key_rotation && aws_kms_key.shared_pages.deletion_window_in_days == 30 && aws_kms_alias.shared_pages.name == "alias/zuz-shared-pages" && length(data.aws_iam_policy_document.shared_pages_key.statement) == 2
    error_message = "the topic key rotates, has a 30-day deletion window, an alias and two statements (account root, CloudWatch)"
  }

  assert {
    condition = length([
      for st in data.aws_iam_policy_document.shared_pages_key.statement : st
      if toset(flatten([for p in st.principals : p.identifiers])) == toset(["cloudwatch.amazonaws.com"]) &&
      toset(st.actions) == toset(["kms:GenerateDataKey*", "kms:Decrypt"]) &&
      length([for c in st.condition : c if c.test == "StringEquals" && c.variable == "aws:SourceAccount" && toset(c.values) == toset(["111111111111"])]) == 1 &&
      length([for c in st.condition : c if c.test == "ArnLike" && c.variable == "aws:SourceArn" && toset(c.values) == toset(["arn:aws:cloudwatch:us-east-1:111111111111:alarm:zuz-prod-assume-*"])]) == 1
    ]) == 1
    error_message = "the key lets cloudwatch.amazonaws.com GenerateDataKey* and Decrypt only from the shared account and only for the two alarms' name prefix"
  }

  assert {
    condition     = startswith(aws_cloudwatch_metric_alarm.break_glass_assumed.alarm_name, "zuz-prod-assume-") && startswith(aws_cloudwatch_metric_alarm.access_role_assumed.alarm_name, "zuz-prod-assume-")
    error_message = "both alarm names share the prefix the key policy names"
  }

  assert {
    condition     = aws_sns_topic_subscription.shared_pager.endpoint == "https://pager.example.test/events" && aws_sns_topic_subscription.shared_pager.protocol == "https"
    error_message = "the one subscription is var.pager_endpoint over https"
  }

  assert {
    condition     = var.region != "" && can(regex("(?s)variable \"pager_endpoint\" \\{.*?\n\\}", file("envs/shared/variables.tf"))) && strcontains(regex("(?s)variable \"pager_endpoint\" \\{.*?\n\\}", file("envs/shared/variables.tf")), "sensitive   = true") && !can(regex("default\\s*=", regex("(?s)variable \"pager_endpoint\" \\{.*?\n\\}", file("envs/shared/variables.tf"))))
    error_message = "pager_endpoint is sensitive and has no default"
  }
}

run "prod_rules_untouched_and_docs" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = var.region != "" && strcontains(file("envs/prod/main.tf"), "resource \"aws_cloudwatch_event_rule\" \"break_glass_assumed\"") && strcontains(file("envs/prod/main.tf"), "resource \"aws_cloudwatch_event_target\" \"break_glass_assumed\"") && strcontains(file("envs/prod/main.tf"), "resource \"aws_cloudwatch_event_rule\" \"access_role_assumed\"") && strcontains(file("envs/prod/main.tf"), "resource \"aws_cloudwatch_event_target\" \"access_role_assumed\"")
    error_message = "the prod EventBridge rules and targets stay (the fast path for the prod region)"
  }

  assert {
    condition     = var.region != "" && !can(regex("(?i)only (AssumeRole calls logged in |STS calls logged in )?eu-west-1|sees only", file("../../docs/setup/prod-access.md"))) && !can(regex("(?i)sees only STS calls", file("../../docs/setup/prod-pipeline.md")))
    error_message = "the docs no longer say the alarms see eu-west-1 only"
  }

  assert {
    condition     = var.region != "" && strcontains(file("../../docs/setup/prod-pipeline.md"), "zuz-shared-pages") && strcontains(file("../../docs/setup/prod-pipeline.md"), "twice") && strcontains(file("../../docs/setup/prod-access.md"), "twice") && strcontains(file("../../docs/setup/prod-pipeline.md"), "/zuz/org-cloudtrail")
    error_message = "the docs name the shared alarm and topic and say a call in the prod region may page twice"
  }
}

# The topic's ARN is known only after an apply: the alarms and their topic alone are applied against the mocks.
run "alarm_action_is_the_shared_topic" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_cloudwatch_metric_alarm.break_glass_assumed, aws_cloudwatch_metric_alarm.access_role_assumed]
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.break_glass_assumed.alarm_actions == toset([aws_sns_topic.shared_pages.arn]) && aws_cloudwatch_metric_alarm.access_role_assumed.alarm_actions == toset([aws_sns_topic.shared_pages.arn])
    error_message = "the shared pages topic is the only alarm action"
  }

  assert {
    condition     = aws_sns_topic.shared_pages.kms_master_key_id == aws_kms_key.shared_pages.arn && aws_sns_topic.shared_pages.kms_master_key_id != "alias/aws/sns"
    error_message = "the topic is encrypted with its own customer-managed key, not the AWS-managed alias"
  }

  assert {
    condition     = var.region != "" && !strcontains(file("envs/shared/main.tf"), "module \"kms_pages\"") && strcontains(file("envs/shared/main.tf"), "service_principals = [\"cloudtrail.amazonaws.com\", \"logs.$${var.region}.amazonaws.com\"]")
    error_message = "the topic key is inline, not a module instance, and module.kms_audit is not widened"
  }
}
