# T-1271 (b), from the T-0039 review: staging's zuz-deploy (which every pull-request preview job reaches) may create a bounded zuz-*
# role, and IAM has no condition key on a trust policy's principals, so such a role could trust an account outside the organization or
# an identity provider: lasting access to staging outside GitHub. envs/shared enables resource control policies (RCPs) and attaches
# zuz-staging-external-trust to the staging member account: a Deny, on staging's role/zuz-*, of
#   - sts:AssumeRole by any principal outside the organization (aws:PrincipalOrgID), AWS service principals left alone
#     (aws:PrincipalIsAWSService), as AWS's data-perimeter example EnforceOrgIdentities does;
#   - sts:AssumeRoleWithWebIdentity and sts:AssumeRoleWithSAML outright (no staging role is federated: the GitHub OIDC roles are in
#     club-shared, staging has no OIDC provider, and zuz-deploy can create none; it may create saml-provider/zuz-*).
# Ungated: every staging role a workflow assumes is assumed by a club-shared role session, inside the organization.
#
# Two kinds of runs. The envs/shared plans assert the policy's structure exactly (statements, actions, resources, conditions) and the
# attachment. The rcp-evaluator runs (tests/rcp-evaluator, a test-only model of RCP evaluation; no root uses it) judge the rendering of
# that same structure against fixed probes, then broken versions of it, and assert exactly which probes catch each break. The model is
# our reading of IAM, so it cannot catch a misreading the policy shares; docs/setup/release.md's post-apply probe checks AWS itself.
# Not covered: RCPs bind nothing until envs/shared is applied.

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
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
}

# The organization and staging get fixed ids (prod's is prod_account_id, T-1305), so the policy names staging's account and the organization's id.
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
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
  }
  prod_account_id = "555555555555"
  pager_endpoint  = "https://pager.example.test/events"

  # T-1301: the provider's rendering of data.aws_iam_policy_document.prod_external_trust (minified; ids as overridden here).
  prod_rcp_json = <<-EOT
    {"Version":"2012-10-17","Statement":[
      {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole","Resource":"arn:aws:iam::555555555555:role/zuz-*","Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
      {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole","Resource":"arn:aws:iam::555555555555:role/zuz-*","Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"Null":{"aws:SourceAccount":"false"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}},
      {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],"Resource":"arn:aws:iam::555555555555:role/zuz-*"}
    ]}
  EOT

  # Every .tf of the prod stacks (envs/prod, envs/prod-pipeline) and of the modules they use, found from the `source = "../../modules/x"`
  # lines (and one level of `source = "../x"` inside those): the drift test scans all of them, not a list kept by hand. envs/prod-access
  # is left out: its one role, OrganizationAccountAccessRole, is not zuz-*.
  prod_scanned_files = flatten([
    for d in concat(["envs/prod", "envs/prod-pipeline"], [for m in distinct(concat(
      flatten([for r in ["envs/prod", "envs/prod-pipeline"] : [for f in fileset(r, "**/*.tf") : [for x in regexall("source\\s*=\\s*\"\\.\\./\\.\\./modules/([a-z-]+)\"", file("${r}/${f}")) : x[0]]]]),
      flatten([for r in ["envs/prod", "envs/prod-pipeline"] : [for f in fileset(r, "**/*.tf") : [for x in regexall("source\\s*=\\s*\"\\.\\./\\.\\./modules/([a-z-]+)\"", file("${r}/${f}")) : [for g in fileset("modules/${x[0]}", "**/*.tf") : [for y in regexall("source\\s*=\\s*\"\\.\\./([a-z-]+)\"", file("modules/${x[0]}/${g}")) : y[0]]]]]]),
    )) : "modules/${m}"]) : [for f in fileset(d, "**/*.tf") : "${d}/${f}"]
  ])

  # Step 0 of T-1301 (docs/setup/release.md, "Prod's external-trust RCP"): every prod zuz-* role and who assumes it. The first block is
  # every role a principal assumes from inside the organization (a club-shared role session), the second every AWS service principal
  # (the trust policies' own source conditions are not repeated: a service is judged by the RCP's two keys), the third what must stay refused.
  prod_probes = {
    ci_prod_to_zuz_deploy = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-deploy", denied = false, context = { "aws:PrincipalOrgID" = "o-test000000", "aws:PrincipalIsAWSService" = "false" } }
    handoff_to_starter    = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline-start", denied = false, context = { "aws:PrincipalOrgID" = "o-test000000", "aws:PrincipalIsAWSService" = "false" } }
    sso_to_break_glass    = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-break-glass", denied = false, context = { "aws:PrincipalOrgID" = "o-test000000", "aws:PrincipalIsAWSService" = "false" } }
    # Services that send no source keys (an open question, T-1298) and services that send both.
    backup_service            = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-backup", denied = false, context = { "aws:PrincipalIsAWSService" = "true" } }
    rds_monitoring_service    = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-rds-monitoring", denied = false, context = { "aws:PrincipalIsAWSService" = "true" } }
    flow_logs_service         = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-vpc-flow-logs", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    ecs_task_service          = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-api-main-task", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    ecs_execution_service     = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-api-main-execution", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    migrate_execution_service = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-migrate-execution", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    codepipeline_service      = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    codebuild_verify_service  = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline-verify", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    codebuild_deploy_service  = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline-deploy", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    # T-1301 review: the service statement's two edge cases, asserted by name. A prod service call that carries its own aws:SourceAccount
    # and the organization's aws:SourceOrgID passes; one that carries aws:SourceAccount and NO aws:SourceOrgID is denied (the IfExists
    # operator is true for an absent key), so the gate relies on AWS populating aws:SourceOrgID for an organization member.
    prod_service_own_account_and_org   = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-api-main-task", denied = false, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555", "aws:SourceOrgID" = "o-test000000" } }
    prod_service_source_account_no_org = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-api-main-task", denied = true, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "555555555555" } }
    # Refused: an account outside the organization (also the break-glass and starter roles), any federation, a service driven by another
    # customer's resource (a foreign organization, or a foreign account in none).
    outside_to_zuz_deploy   = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-deploy", denied = true, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
    outside_to_break_glass  = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-break-glass", denied = true, context = { "aws:PrincipalIsAWSService" = "false" } }
    outside_to_starter      = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline-start", denied = true, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
    github_web_identity     = { action = "sts:AssumeRoleWithWebIdentity", resource = "arn:aws:iam::555555555555:role/zuz-deploy", denied = true, context = { "token.actions.githubusercontent.com:sub" = "repo:someone/else:ref:refs/heads/main" } }
    saml_to_break_glass     = { action = "sts:AssumeRoleWithSAML", resource = "arn:aws:iam::555555555555:role/zuz-break-glass", denied = true, context = { "saml:aud" = "https://signin.aws.amazon.com/saml" } }
    foreign_org_service     = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-backup", denied = true, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" } }
    foreign_account_service = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-prod-pipeline-deploy", denied = true, context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999" } }
    # Not zuz-*: OrganizationAccountAccessRole (envs/prod-access) and the legacy systems' roles are untouched by this RCP.
    outside_to_access_role = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = false, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
    outside_to_legacy_role = { action = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/legacy-etl", denied = false, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
  }
}

# The organization and the member accounts are applied alone first (against the mocks), so their ids are known to the plan, as a real
# organization's are after its first apply.
run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

run "rcp_refuses_outside_principals_and_federation" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = toset(aws_organizations_organization.this.enabled_policy_types) == toset(["SERVICE_CONTROL_POLICY", "RESOURCE_CONTROL_POLICY"])
    error_message = "the organization enables resource control policies beside SCPs"
  }

  assert {
    condition = (
      aws_organizations_policy.staging_external_trust.name == "zuz-staging-external-trust" &&
      aws_organizations_policy.staging_external_trust.type == "RESOURCE_CONTROL_POLICY" &&
      aws_organizations_policy.staging_external_trust.content == data.aws_iam_policy_document.staging_external_trust.json
    )
    error_message = "zuz-staging-external-trust is a resource control policy whose content is the policy document"
  }

  assert {
    condition     = aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    error_message = "the RCP is attached to the staging member account alone (not prod, not the root)"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.staging_external_trust.statement : s.sid]) == toset([
      "DenyAssumeRoleOutsideOrganization", "DenyServiceAssumeRoleFromOutsideOrganization", "DenyFederation",
      ]) && alltrue([
      for s in data.aws_iam_policy_document.staging_external_trust.statement :
      s.effect == "Deny" && toset(s.resources) == toset(["arn:aws:iam::444444444444:role/zuz-*"]) &&
      s.not_actions == null && s.not_resources == null && length(s.not_principals) == 0 &&
      length(s.principals) == 1 && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
    ])
    error_message = "three Deny statements, Principal *, on staging's role/zuz-* alone"
  }

  # sts:AssumeRole alone: sts:TagSession and sts:SetSourceIdentity are authorized only within an assume call, which this refuses.
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : toset(s.actions) if s.sid == "DenyAssumeRoleOutsideOrganization"
      ]) == toset(["sts:AssumeRole"]) && toset(flatten([
        for s in data.aws_iam_policy_document.staging_external_trust.statement : [
          for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"
        ] if s.sid == "DenyAssumeRoleOutsideOrganization"
      ])) == toset([
      "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000",
      "BoolIfExists aws:PrincipalIsAWSService false",
    ])
    error_message = "DenyAssumeRoleOutsideOrganization denies sts:AssumeRole unless the principal is in the organization or an AWS service"
  }

  # T-1298: AWS's confused-deputy sample, composed from the organization's id (no literal in main.tf).
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : toset(s.actions) if s.sid == "DenyServiceAssumeRoleFromOutsideOrganization"
      ]) == toset(["sts:AssumeRole"]) && toset(flatten([
        for s in data.aws_iam_policy_document.staging_external_trust.statement : [
          for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"
        ] if s.sid == "DenyServiceAssumeRoleFromOutsideOrganization"
      ])) == toset([
      "Bool aws:PrincipalIsAWSService true",
      "Null aws:SourceAccount false",
      "StringNotEqualsIfExists aws:SourceOrgID o-test000000",
    ])
    error_message = "DenyServiceAssumeRoleFromOutsideOrganization denies a service's sts:AssumeRole carrying aws:SourceAccount and an aws:SourceOrgID other than the organization's"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement :
      toset(s.actions) == toset(["sts:AssumeRoleWithWebIdentity", "sts:AssumeRoleWithSAML"]) && length(s.condition) == 0
      if s.sid == "DenyFederation"
    ])
    error_message = "DenyFederation denies web identity and SAML federation outright, with no condition"
  }
}

# Ungated: the back-out value of staging_deploy_cutover leaves the RCP in place (no role deploy.yml assumes is refused by it).
run "rcp_is_not_gated_on_the_cutover" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    staging_deploy_cutover = false
  }

  assert {
    condition = (
      var.staging_deploy_cutover == false &&
      aws_organizations_policy.staging_external_trust.type == "RESOURCE_CONTROL_POLICY" &&
      aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    )
    error_message = "the RCP is planned with the cut-over off too"
  }
}

# ---- the model: the rendering of the structure asserted above, then broken versions --------------------------------------------

# The JSON the AWS provider renders from the structure asserted above (ids as overridden here).
run "model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"Null":{"aws:SourceAccount":"false"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  # Ties this rendering to the structure the envs/shared run asserts.
  assert {
    condition = jsonencode(output.statements) == jsonencode({
      DenyAssumeRoleOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::444444444444:role/zuz-*"]
        conditions = ["BoolIfExists aws:PrincipalIsAWSService false", "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000"]
      }
      DenyServiceAssumeRoleFromOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::444444444444:role/zuz-*"]
        conditions = ["Bool aws:PrincipalIsAWSService true", "Null aws:SourceAccount false", "StringNotEqualsIfExists aws:SourceOrgID o-test000000"]
      }
      DenyFederation = {
        deny      = true, everyone = true, actions = ["sts:assumerolewithsaml", "sts:assumerolewithwebidentity"]
        resources = ["arn:aws:iam::444444444444:role/zuz-*"], conditions = []
      }
    })
    error_message = "the rendering is the asserted structure"
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition = output.verdicts == {
      outside_organization     = true
      outside_any_organization = true
      organization_principal   = false
      aws_service              = false
      github_web_identity      = true
      other_web_identity       = true
      saml_federation          = true
    }
    error_message = "outside principals and every federated identity are refused; the organization's roles and AWS services are not"
  }
}

# The AWS service exemption dropped: services could no longer assume the roles they run as (ECS tasks, RDS monitoring, Backup).
run "model_broken_without_the_service_exemption" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["aws_service"])
    error_message = "without BoolIfExists aws:PrincipalIsAWSService the service probe is refused (got: ${join(", ", output.mismatches)})"
  }
}

# The organization condition inverted (StringEqualsIfExists): the organization's own roles refused, outside accounts admitted.
run "model_broken_organization_condition_inverted" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["organization_principal", "outside_organization"])
    error_message = "the inverted condition is caught on both sides (got: ${join(", ", output.mismatches)})"
  }
}

# Web identity dropped from DenyFederation: a role trusting any OIDC provider, GitHub included, would be reachable.
run "model_broken_without_the_web_identity_deny" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["github_web_identity", "other_web_identity"])
    error_message = "without the web-identity Deny both web identities are caught being admitted (got: ${join(", ", output.mismatches)})"
  }
}

# The organization statement narrowed to zuz-deploy: a new bounded role (zuz-x-probe) trusting an outside account is reachable.
run "model_broken_resource_narrowed" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-deploy",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["outside_organization"])
    error_message = "role/zuz-deploy alone is caught admitting an outside principal to another zuz-* role (got: ${join(", ", output.mismatches)})"
  }
}

# An operator the model does not know (ForAnyValue:...) judges no probe: every probe is a mismatch, never a silent "allowed".
run "model_broken_unknown_operator_fails_closed" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"ForAnyValue:StringNotEquals":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}}
      ]}
    EOT
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unknown operator makes every probe a mismatch (got: ${join(", ", output.mismatches)})"
  }
}

# An empty document refuses nothing: each probe that must be refused is flagged.
run "model_broken_empty_policy_refuses_nothing" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
  }

  assert {
    condition = output.mismatches == tolist([
      "github_web_identity", "other_web_identity", "outside_any_organization", "outside_organization", "saml_federation",
    ])
    error_message = "an empty policy is caught admitting every outside principal (got: ${join(", ", output.mismatches)})"
  }
}

# T-1298: the service statement against probes of its own. Both runs share the probes; only the policy differs.
# The size check: AWS caps an RCP at 5,120 characters, and the rendered policy (whitespace included) must stay well inside it.
run "model_service_confused_deputy" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"Null":{"aws:SourceAccount":"false"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}}
      ]}
    EOT
    probes = {
      service_in_organization = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "444444444444", "aws:SourceOrgID" = "o-test000000" }
      }
      service_foreign_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
      service_foreign_account_no_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999" }
      }
      service_without_source_account = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-deploy-record", denied = false
        context = { "aws:PrincipalIsAWSService" = "true" }
      }
      service_foreign_org_only = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceOrgID" = "o-outside00000" }
      }
      organization_principal = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-deploy-record", denied = false
        context = { "aws:PrincipalIsAWSService" = "false", "aws:PrincipalOrgID" = "o-test000000", "aws:SourceOrgID" = "o-outside00000", "aws:SourceAccount" = "999999999999" }
      }
      # zuz-break-glass is in prod, not staging: role/zuz-* here names staging's account alone.
      break_glass_is_not_a_staging_role = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-break-glass", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
    }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every service probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = length(var.policy_json) < 5120
    error_message = "the policy stays within AWS's RCP size limit"
  }
}

# The Null key dropped: a service that sends no aws:SourceAccount (every integration that does not set it) is refused too.
run "model_broken_without_the_null_key" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}}
      ]}
    EOT
    probes = {
      service_without_source_account = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true" }
      }
      service_foreign_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
    }
  }

  assert {
    condition     = output.mismatches == tolist(["service_without_source_account"])
    error_message = "without the Null key a service with no aws:SourceAccount is refused (got: ${join(", ", output.mismatches)})"
  }
}

# ---- T-1301: the prod counterpart, behind attach_rcp_to_prod (default false) --------------------------------------------------------
# Prod is an existing account that joins the organization by invitation (T-1305), and the policy goes on it only after T-1316's audit.
# T-1316's shape: the policy is created always (an unattached policy binds nothing), the attachment is gated and needs prod_account_joined.

run "prod_rcp_is_built_and_not_attached_by_default" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition = (
      var.attach_rcp_to_prod == false && length(aws_organizations_policy_attachment.prod_external_trust) == 0 &&
      aws_organizations_policy.prod_external_trust.name == "zuz-prod-external-trust" &&
      aws_organizations_policy.prod_external_trust.type == "RESOURCE_CONTROL_POLICY" &&
      aws_organizations_policy.prod_external_trust.content == data.aws_iam_policy_document.prod_external_trust.json
    )
    error_message = "by default zuz-prod-external-trust is planned and attached to nothing; staging's attachment is unchanged"
  }

  assert {
    condition     = aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    error_message = "staging keeps its own RCP attachment"
  }

  # The policy's structure: staging's three statements, on prod's role/zuz-* alone, composed from the organization id and var.prod_account_id.
  assert {
    condition = toset([for s in data.aws_iam_policy_document.prod_external_trust.statement : s.sid]) == toset([
      "DenyAssumeRoleOutsideOrganization", "DenyServiceAssumeRoleFromOutsideOrganization", "DenyFederation",
      ]) && alltrue([
      for s in data.aws_iam_policy_document.prod_external_trust.statement :
      s.effect == "Deny" && toset(s.resources) == toset(["arn:aws:iam::555555555555:role/zuz-*"]) &&
      s.not_actions == null && s.not_resources == null && length(s.not_principals) == 0 &&
      length(s.principals) == 1 && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
    ])
    error_message = "three Deny statements, Principal *, on prod's role/zuz-* alone, none exempting a role by name (zuz-break-glass is reached from inside the organization only)"
  }

  assert {
    condition = jsonencode({
      for sid in ["DenyAssumeRoleOutsideOrganization", "DenyServiceAssumeRoleFromOutsideOrganization", "DenyFederation"] : sid => one([
        for s in data.aws_iam_policy_document.prod_external_trust.statement : {
          actions    = sort(s.actions)
          conditions = sort([for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"])
        } if s.sid == sid
      ])
      }) == jsonencode({
      DenyAssumeRoleOutsideOrganization = {
        actions    = ["sts:AssumeRole"]
        conditions = ["BoolIfExists aws:PrincipalIsAWSService false", "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000"]
      }
      DenyFederation = { actions = ["sts:AssumeRoleWithSAML", "sts:AssumeRoleWithWebIdentity"], conditions = [] }
      DenyServiceAssumeRoleFromOutsideOrganization = {
        actions    = ["sts:AssumeRole"]
        conditions = ["Bool aws:PrincipalIsAWSService true", "Null aws:SourceAccount false", "StringNotEqualsIfExists aws:SourceOrgID o-test000000"]
      }
    })
    error_message = "the prod RCP carries staging's conditions (T-1271) and T-1298's aws:SourceOrgID statement, composed from the organization's id"
  }

  # AWS allows 5 RCPs on one target and RCPFullAWSAccess (attached by default) counts: this stack adds one to prod.
  assert {
    condition     = 1 + length(aws_organizations_policy_attachment.prod_external_trust) <= 5 - 1
    error_message = "prod's RCP attachments (this policy plus RCPFullAWSAccess) stay within AWS's 5 per target, with room to spare"
  }
}

run "prod_rcp_attaches_to_prod_when_gated_and_joined" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    attach_rcp_to_prod  = true
    prod_account_joined = true
    prod_account_email  = "legacy-root@zuz.test"
  }

  assert {
    condition = (
      length(aws_organizations_policy_attachment.prod_external_trust) == 1 &&
      aws_organizations_policy_attachment.prod_external_trust[0].target_id == "555555555555" &&
      aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    )
    error_message = "with both gates set the RCP is attached to prod's account (var.prod_account_id), and staging keeps its own"
  }

  assert {
    condition     = length(aws_organizations_policy_attachment.guardrails_prod) == 0
    error_message = "the RCP gate is independent of attach_region_scp_to_prod: the SCP stays off"
  }
}

# An account outside the organization takes no policy: the gate alone, before prod accepts the invitation, fails the plan.
run "prod_rcp_refuses_prod_before_it_joins" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    attach_rcp_to_prod = true
  }

  expect_failures = [aws_organizations_policy_attachment.prod_external_trust]
}

run "prod_rcp_joined_alone_attaches_nothing" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_joined = true
    prod_account_email  = "legacy-root@zuz.test"
  }

  assert {
    condition     = length(aws_organizations_policy_attachment.prod_external_trust) == 0
    error_message = "joining the organization does not attach the RCP: only attach_rcp_to_prod does"
  }
}

# AWS caps an RCP at 5,120 characters: a rendering over it fails the plan (6,000 padding characters, as the SCP's run does).
run "prod_rcp_refuses_a_policy_over_the_size_limit" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.prod_external_trust
    values = { json = "{\"Statement\":[],\"Pad\":\"%{for a in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for b in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for c in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for d in [0, 1, 2, 3, 4, 5]}x%{endfor}%{endfor}%{endfor}%{endfor}\"}" }
  }

  expect_failures = [aws_organizations_policy.prod_external_trust]
}

# Step 0's inventory is read from the code, so a role or a principal added later fails here until the inventory (this file's probes,
# docs/setup/release.md and specs/tasks/T-1301.md) is updated and the RCP re-judged. The scan covers every .tf of envs/prod,
# envs/prod-pipeline and the modules they use (var.prod_scanned_files, found from the module sources, not listed by hand). It reads
# the trust documents (data "aws_iam_policy_document" named *trust*, every principal of every identifiers list) and refuses any
# aws_iam_role whose assume_role_policy is not one of them, so a trust written inline cannot hide. The identifiers are as written
# (local names are not resolved: the two service locals are checked beside them).
run "prod_inventory_matches_the_code" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = var.prod_rcp_json
    probes                  = var.prod_probes
  }

  assert {
    condition     = output.probe_count > 0 && length(var.prod_scanned_files) > 40 && contains(var.prod_scanned_files, "modules/rds/main.tf") && contains(var.prod_scanned_files, "modules/prod-pipeline/iam.tf") && contains(var.prod_scanned_files, "modules/kms/main.tf")
    error_message = "the scan finds the prod stacks' files and the modules they use (got ${length(var.prod_scanned_files)} files)"
  }

  # Principals of every trust document: type:identifier, several identifiers per list handled. A new AWS principal (an outside account,
  # a wildcard) or a Federated one fails here.
  assert {
    condition = output.probe_count > 0 && toset(flatten([
      for f in var.prod_scanned_files : [
        for blk in regexall("(?s)data \"aws_iam_policy_document\" \"[a-z_]*trust[a-z_]*\" \\{\n.*?\n\\}\n", file(f)) : [
          for m in regexall("type\\s*=\\s*\"([A-Za-z*]+)\"\\s*identifiers\\s*=\\s*\\[([^\\]]*)\\]", blk) : [
            for id in split(",", m[1]) : "${m[0]}:${replace(trimspace(id), "\"", "")}"
          ]
        ]
      ]
      ])) == toset([
      "Service:backup.amazonaws.com", "Service:monitoring.rds.amazonaws.com", "Service:ecs-tasks.amazonaws.com", "Service:vpc-flow-logs.amazonaws.com",
      "Service:local.codebuild_service", "Service:local.codepipeline_service",
      "AWS:local.ci_prod_role_arn", "AWS:local.handoff_role_arn", "AWS:arn:$${data.aws_partition.current.partition}:iam::$${var.shared_account_id}:root",
    ])
    error_message = "prod's trust policies name exactly the principals the inventory lists (six services, club-shared's CI and handoff roles, club-shared's root for break-glass)"
  }

  assert {
    condition = output.probe_count > 0 && toset(flatten([
      for f in var.prod_scanned_files : [for m in regexall("_service\\s*=\\s*\"([a-z-]+\\.amazonaws\\.com)\"", file(f)) : m[0]]
    ])) == toset(["codebuild.amazonaws.com", "codepipeline.amazonaws.com"])
    error_message = "the two service locals resolve to codebuild and codepipeline"
  }

  # No role carries a trust the scan above did not read.
  assert {
    condition = output.probe_count > 0 && alltrue([
      for f in var.prod_scanned_files :
      length(regexall("assume_role_policy\\s*=", file(f))) == length(regexall("assume_role_policy\\s*=\\s*data\\.aws_iam_policy_document\\.[a-z_]*trust[a-z_]*(\\[0\\])?\\.json", file(f)))
    ])
    error_message = "every prod role's assume_role_policy is a data.aws_iam_policy_document named *trust*, which the scan reads"
  }

  assert {
    condition = output.probe_count > 0 && alltrue([
      for f in var.prod_scanned_files :
      length(regexall("\"Federated\"", file(f))) == 0 && length(regexall("sts:AssumeRoleWith", replace(file(f), "/#[^\n]*/", ""))) == 0
    ])
    error_message = "no prod role trusts a federated principal, so DenyFederation refuses nothing prod uses"
  }
}

run "prod_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = var.prod_rcp_json
    probes                  = var.prod_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every inventory role still assumes from its listed principal, and every outside path is refused (wrong: ${join(", ", output.mismatches)})"
  }

  # The rendering is the structure asserted against envs/shared above.
  assert {
    condition = jsonencode(output.statements) == jsonencode({
      DenyAssumeRoleOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::555555555555:role/zuz-*"]
        conditions = ["BoolIfExists aws:PrincipalIsAWSService false", "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000"]
      }
      DenyServiceAssumeRoleFromOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::555555555555:role/zuz-*"]
        conditions = ["Bool aws:PrincipalIsAWSService true", "Null aws:SourceAccount false", "StringNotEqualsIfExists aws:SourceOrgID o-test000000"]
      }
      DenyFederation = {
        deny      = true, everyone = true, actions = ["sts:assumerolewithsaml", "sts:assumerolewithwebidentity"]
        resources = ["arn:aws:iam::555555555555:role/zuz-*"], conditions = []
      }
    })
    error_message = "the prod rendering is the asserted structure"
  }

  # The break-glass role: reachable from a club-shared role session, refused from outside the organization and by any federation.
  assert {
    condition = (
      output.verdicts["sso_to_break_glass"] == false && output.verdicts["outside_to_break_glass"] == true &&
      output.verdicts["saml_to_break_glass"] == true
    )
    error_message = "zuz-break-glass is reachable only from inside the organization (no exemption by name)"
  }

  assert {
    condition = (
      output.verdicts["prod_service_own_account_and_org"] == false && output.verdicts["prod_service_source_account_no_org"] == true &&
      output.verdicts["backup_service"] == false
    )
    error_message = "a prod service call with its SourceAccount and the organization's SourceOrgID passes; one with SourceAccount and no SourceOrgID is denied; a key-less service call passes"
  }

  assert {
    condition     = length(var.prod_rcp_json) < 5120
    error_message = "the policy stays within AWS's RCP size limit"
  }
}

# The AWS service exemption dropped: every service-assumed prod role (ECS, Backup, RDS monitoring, flow logs, CodeBuild, CodePipeline) breaks.
run "prod_model_broken_without_the_service_exemption" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = replace(var.prod_rcp_json, ",\"BoolIfExists\":{\"aws:PrincipalIsAWSService\":\"false\"}", "")
    probes                  = var.prod_probes
  }

  assert {
    condition = output.mismatches == tolist([
      "backup_service", "codebuild_deploy_service", "codebuild_verify_service", "codepipeline_service", "ecs_execution_service",
      "ecs_task_service", "flow_logs_service", "migrate_execution_service", "prod_service_own_account_and_org", "rds_monitoring_service",
    ])
    error_message = "without the exemption every service probe is caught being refused (got: ${join(", ", output.mismatches)})"
  }
}

# The Null key dropped: Backup and RDS monitoring, which may send no aws:SourceAccount, are refused.
run "prod_model_broken_without_the_null_key" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = replace(var.prod_rcp_json, "\"Null\":{\"aws:SourceAccount\":\"false\"},", "")
    probes                  = var.prod_probes
  }

  assert {
    condition     = output.mismatches == tolist(["backup_service", "rds_monitoring_service"])
    error_message = "without the Null key the services that send no source account are refused (got: ${join(", ", output.mismatches)})"
  }
}

# The outside-organization statement narrowed to zuz-deploy (staging's old shape): the break-glass and starter roles are reachable from outside.
run "prod_model_broken_resource_narrowed" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = replace(var.prod_rcp_json, "\"Resource\":\"arn:aws:iam::555555555555:role/zuz-*\",\"Condition\":{\"StringNotEqualsIfExists\"", "\"Resource\":\"arn:aws:iam::555555555555:role/zuz-deploy\",\"Condition\":{\"StringNotEqualsIfExists\"")
    probes                  = var.prod_probes
  }

  assert {
    condition     = output.mismatches == tolist(["outside_to_break_glass", "outside_to_starter"])
    error_message = "narrowing the statement to zuz-deploy is caught admitting outside principals to the other roles (got: ${join(", ", output.mismatches)})"
  }
}

# Statement 2 (the service confused-deputy deny) dropped: services driven from a foreign account or organization, or without an
# aws:SourceOrgID, are admitted (statement 1 exempts every service).
run "prod_model_broken_without_the_service_deny" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = replace(var.prod_rcp_json, "/\\{\"Sid\":\"DenyServiceAssumeRole[^\n]*\n/", "")
    probes                  = var.prod_probes
  }

  assert {
    condition     = output.mismatches == tolist(["foreign_account_service", "foreign_org_service", "prod_service_source_account_no_org"])
    error_message = "without statement 2 the three denied service probes are caught being admitted (got: ${join(", ", output.mismatches)})"
  }
}

# DenyFederation dropped: web identity and SAML reach zuz-* roles.
run "prod_model_broken_without_deny_federation" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::555555555555:role/"
    policy_json             = replace(var.prod_rcp_json, "/,\\s*\\{\"Sid\":\"DenyFederation\"[^\n]*/", "")
    probes                  = var.prod_probes
  }

  assert {
    condition     = output.mismatches == tolist(["github_web_identity", "saml_to_break_glass"])
    error_message = "without DenyFederation both federation probes are caught being admitted (got: ${join(", ", output.mismatches)})"
  }
}
