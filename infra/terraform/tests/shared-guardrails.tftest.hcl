# T-1306: the SCP zuz-guardrails binds staging always and prod only when attach_region_scp_to_prod (default false) and
# prod_account_joined are both set; never the organization root, which would bind prod the moment it accepts the invitation. The
# allowed regions are eu-west-1, eu-central-1 and us-east-1. Two statements guard the operator role (OrganizationAccountAccessRole):
# ProtectAccountPublicAccessBlock (only that role may set the account public-access block) and ProtectOrganizationAccessRole (only
# that role may change itself, so no other administrator can rewrite its trust and pass the first).
#
# The envs/shared plans assert the attachments, the gate and the statements exactly. The rcp-evaluator runs (T-1271's test-only model,
# extended for SCPs) judge the rendering of that whole policy, then broken versions of it (var.scp_json with one edit), against fixed
# probes. The model is our reading of IAM; docs/setup/release.md's post-apply probe checks AWS itself. Nothing reaches AWS.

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
  prod_account_id           = "555555555555"
  pager_endpoint            = "https://pager.example.test/events"
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
  }

  # The provider's rendering of data.aws_iam_policy_document.scp (minified; ids as overridden here), one statement per line.
  scp_json = <<-EOT
    {"Version":"2012-10-17","Statement":[
      {"Sid":"DenyLeavingOrganization","Effect":"Deny","Action":"organizations:LeaveOrganization","Resource":"*"},
      {"Sid":"ProtectAuditTrailAndGuardrails","Effect":"Deny","Action":["securityhub:DisableSecurityHub","cloudtrail:UpdateTrail","cloudtrail:StopLogging","cloudtrail:DeleteTrail","backup:DeleteBackupVaultLockConfiguration"],"Resource":"*"},
      {"Sid":"ProtectAccountPublicAccessBlock","Effect":"Deny","Action":"s3:PutAccountPublicAccessBlock","Resource":"*","Condition":{"ArnNotLike":{"aws:PrincipalArn":"arn:aws:iam::*:role/OrganizationAccountAccessRole"}}},
      {"Sid":"ProtectOrganizationAccessRole","Effect":"Deny","Action":["iam:UpdateRole","iam:UpdateAssumeRolePolicy","iam:UntagRole","iam:TagRole","iam:PutRolePolicy","iam:PutRolePermissionsBoundary","iam:DetachRolePolicy","iam:DeleteRolePolicy","iam:DeleteRolePermissionsBoundary","iam:DeleteRole","iam:CreateRole","iam:AttachRolePolicy"],"Resource":"arn:aws:iam::*:role/OrganizationAccountAccessRole","Condition":{"ArnNotLike":{"aws:PrincipalArn":"arn:aws:iam::*:role/OrganizationAccountAccessRole"}}},
      {"Sid":"DenyRegionsOutsideAllowList","Effect":"Deny","NotAction":["wafv2:*","waf:*","trustedadvisor:*","tag:*","support:*","sts:*","sso:*","shield:*","s3:ListAllMyBuckets","s3:GetAccountPublicAccessBlock","route53domains:*","route53:*","pricing:*","organizations:*","kms:*","iam:*","health:*","globalaccelerator:*","cur:*","cloudfront:*","ce:*","budgets:*","aws-portal:*","aws-marketplace:*","acm:*","account:*","access-analyzer:*","a4b:*"],"Resource":"*","Condition":{"StringNotEquals":{"aws:RequestedRegion":["eu-west-1","eu-central-1","us-east-1"]}}},
      {"Sid":"ProtectStagingDeployRecord","Effect":"Deny","Action":["ssm:UnlabelParameterVersion","ssm:RemoveTagsFromResource","ssm:PutResourcePolicy","ssm:PutParameter","ssm:LabelParameterVersion","ssm:DeleteResourcePolicy","ssm:DeleteParameters","ssm:DeleteParameter","ssm:AddTagsToResource"],"Resource":["arn:aws:ssm:*:*:parameter/zuz/staging/deployed-*","arn:aws:ssm:*:*:parameter/zuz/staging/deploy-in-progress*"],"Condition":{"ArnNotEquals":{"aws:PrincipalArn":"arn:aws:iam::444444444444:role/zuz-deploy-record"}}}
    ]}
  EOT
  scp_probes = {
    pab_staging_operator      = { action = "s3:PutAccountPublicAccessBlock", resource = "*", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/OrganizationAccountAccessRole", "aws:RequestedRegion" = "us-east-1" } }
    pab_prod_operator         = { action = "s3:PutAccountPublicAccessBlock", resource = "*", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", "aws:RequestedRegion" = "us-east-1" } }
    pab_staging_deploy        = { action = "s3:PutAccountPublicAccessBlock", resource = "*", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/zuz-deploy", "aws:RequestedRegion" = "us-east-1" } }
    legacy_admin_update_trust = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/legacy-admin", "aws:RequestedRegion" = "us-east-1" } }
    legacy_admin_attach       = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/legacy-admin", "aws:RequestedRegion" = "us-east-1" } }
    legacy_admin_delete       = { action = "iam:DeleteRole", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/legacy-admin", "aws:RequestedRegion" = "us-east-1" } }
    sso_admin_update_trust    = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::444444444444:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_0123456789abcdef", "aws:RequestedRegion" = "us-east-1" } }
    sso_admin_attach          = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::444444444444:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_0123456789abcdef", "aws:RequestedRegion" = "us-east-1" } }
    sso_admin_delete          = { action = "iam:DeleteRole", resource = "arn:aws:iam::444444444444:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_0123456789abcdef", "aws:RequestedRegion" = "us-east-1" } }
    self_put_policy           = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", "aws:RequestedRegion" = "us-east-1" } }
    self_attach               = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", "aws:RequestedRegion" = "us-east-1" } }
    self_update_trust         = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::555555555555:role/OrganizationAccountAccessRole", "aws:RequestedRegion" = "us-east-1" } }
    zuz_deploy_update_trust   = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::444444444444:role/OrganizationAccountAccessRole", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/zuz-deploy", "aws:RequestedRegion" = "us-east-1" } }
    workload_allowed_region   = { action = "ecs:CreateService", resource = "*", denied = false, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/zuz-deploy", "aws:RequestedRegion" = "eu-central-1" } }
    workload_other_region     = { action = "ecs:CreateService", resource = "*", denied = true, context = { "aws:PrincipalArn" = "arn:aws:iam::444444444444:role/zuz-deploy", "aws:RequestedRegion" = "ap-southeast-1" } }
  }
}

run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

# The defaults: three regions, staging alone bound, prod's gate off, the two operator-role guards exactly.
run "guardrails_bind_staging_alone_by_default" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition = var.allowed_regions == tolist(["eu-west-1", "eu-central-1", "us-east-1"]) && contains(var.allowed_regions, var.region) && one([
      for s in data.aws_iam_policy_document.scp.statement : [for c in s.condition : "${c.test} ${c.variable} ${join(",", sort(c.values))}"]
      if s.sid == "DenyRegionsOutsideAllowList"
    ]) == ["StringNotEquals aws:RequestedRegion eu-central-1,eu-west-1,us-east-1"]
    error_message = "allowed_regions defaults to eu-west-1, eu-central-1 and us-east-1 (region among them), and the region deny carries exactly that list"
  }

  assert {
    condition = (
      var.attach_region_scp_to_prod == false && length(aws_organizations_policy_attachment.guardrails_prod) == 0 &&
      aws_organizations_policy_attachment.guardrails_staging.target_id == "444444444444"
    )
    error_message = "by default zuz-guardrails is attached to the staging account alone (attach_region_scp_to_prod defaults to false)"
  }

  assert {
    condition = alltrue([
      for t in concat([aws_organizations_policy_attachment.guardrails_staging.target_id], aws_organizations_policy_attachment.guardrails_prod[*].target_id) :
      !startswith(t, "r-")
    ])
    error_message = "no zuz-guardrails attachment targets the organization root"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.scp.statement : s.sid]) == toset([
      "DenyLeavingOrganization", "ProtectAuditTrailAndGuardrails", "ProtectAccountPublicAccessBlock", "ProtectOrganizationAccessRole",
      "DenyRegionsOutsideAllowList", "ProtectStagingDeployRecord",
      ]) && one([for s in data.aws_iam_policy_document.scp.statement : toset(s.actions) if s.sid == "ProtectAuditTrailAndGuardrails"]) == toset([
      "cloudtrail:StopLogging", "cloudtrail:DeleteTrail", "cloudtrail:UpdateTrail", "securityhub:DisableSecurityHub",
      "backup:DeleteBackupVaultLockConfiguration",
    ])
    error_message = "the SCP keeps its statements, adds the two guards, and ProtectAuditTrailAndGuardrails no longer lists s3:PutAccountPublicAccessBlock"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.scp.statement : {
        effect     = s.effect, actions = toset(s.actions), resources = toset(s.resources)
        conditions = [for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"]
      } if s.sid == "ProtectAccountPublicAccessBlock"
      ]) == {
      effect     = "Deny", actions = toset(["s3:PutAccountPublicAccessBlock"]), resources = toset(["*"])
      conditions = ["ArnNotLike aws:PrincipalArn arn:aws:iam::*:role/OrganizationAccountAccessRole"]
    }
    error_message = "ProtectAccountPublicAccessBlock denies s3:PutAccountPublicAccessBlock to every principal but OrganizationAccountAccessRole"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.scp.statement : {
        effect     = s.effect, actions = toset(s.actions), resources = toset(s.resources)
        conditions = [for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"]
      } if s.sid == "ProtectOrganizationAccessRole"
      ]) == {
      effect = "Deny", resources = toset(["arn:aws:iam::*:role/OrganizationAccountAccessRole"])
      actions = toset([
        "iam:CreateRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
        "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole",
        "iam:DeleteRole", "iam:UpdateRole",
      ])
      conditions = ["ArnNotLike aws:PrincipalArn arn:aws:iam::*:role/OrganizationAccountAccessRole"]
    }
    error_message = "ProtectOrganizationAccessRole denies changes to OrganizationAccountAccessRole by any principal but itself"
  }
}

run "guardrails_bind_prod_when_gated_and_joined" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    attach_region_scp_to_prod = true
    prod_account_joined       = true
    prod_account_email        = "legacy-root@zuz.test"
  }

  assert {
    condition = toset(concat(
      [aws_organizations_policy_attachment.guardrails_staging.target_id], aws_organizations_policy_attachment.guardrails_prod[*].target_id
    )) == toset(["444444444444", "555555555555"])
    error_message = "with both gates set, zuz-guardrails is attached to exactly staging and prod"
  }
}

run "guardrails_refuse_prod_before_it_joins" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    attach_region_scp_to_prod = true
  }

  expect_failures = [aws_organizations_policy_attachment.guardrails_prod]
}

run "allowed_regions_must_include_region" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    allowed_regions = ["eu-west-1", "eu-central-1"]
  }

  expect_failures = [aws_organizations_policy.guardrails]
}

# The SCP size limit: a rendering over 5,120 characters fails the plan.
run "guardrails_refuse_a_policy_over_the_size_limit" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.scp
    # 6,000 padding characters (a template directive: function calls are not allowed in override values).
    values = { json = "{\"Statement\":[],\"Pad\":\"%{for a in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for b in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for c in [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]}%{for d in [0, 1, 2, 3, 4, 5]}x%{endfor}%{endfor}%{endfor}%{endfor}\"}" }
  }

  expect_failures = [aws_organizations_policy.guardrails]
}

# ---- the model: the rendering of the policy asserted above, then broken versions -------------------------------------------------

run "model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    policy_type = "SERVICE_CONTROL_POLICY"
    policy_json = var.scp_json
    probes      = var.scp_probes
  }

  # Ties this rendering to the structure the envs/shared run asserts.
  assert {
    condition = jsonencode([for sid in ["ProtectAccountPublicAccessBlock", "ProtectOrganizationAccessRole"] : output.statements[sid]]) == jsonencode([
      {
        deny       = true, everyone = true, actions = ["s3:putaccountpublicaccessblock"], resources = ["*"]
        conditions = ["ArnNotLike aws:PrincipalArn arn:aws:iam::*:role/OrganizationAccountAccessRole"]
      },
      {
        deny = true, everyone = true, resources = ["arn:aws:iam::*:role/OrganizationAccountAccessRole"]
        actions = sort([for a in [
          "iam:CreateRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
          "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole",
          "iam:DeleteRole", "iam:UpdateRole",
        ] : lower(a)])
        conditions = ["ArnNotLike aws:PrincipalArn arn:aws:iam::*:role/OrganizationAccountAccessRole"]
      },
    ]) && !contains(output.statements["ProtectAuditTrailAndGuardrails"].actions, "s3:putaccountpublicaccessblock") && length(output.statements) == 6
    error_message = "the rendering is the asserted structure"
  }

  assert {
    condition     = length(output.mismatches) == 0 && output.probe_count == 15
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }
}

# The action left in the un-exempted statement: the operator cannot set the block (the owner's step 6 would fail), in either account.
run "model_broken_block_left_unexempted" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    policy_type = "SERVICE_CONTROL_POLICY"
    policy_json = replace(var.scp_json, "\"cloudtrail:DeleteTrail\",", "\"cloudtrail:DeleteTrail\",\"s3:PutAccountPublicAccessBlock\",")
    probes      = var.scp_probes
  }

  assert {
    condition     = output.mismatches == tolist(["pab_prod_operator", "pab_staging_operator"])
    error_message = "both operator probes are caught being denied (got: ${join(", ", output.mismatches)})"
  }
}

# The exemption pinned to staging's role ARN: prod's operator could never set prod's block.
run "model_broken_exemption_pinned_to_one_account" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    policy_type = "SERVICE_CONTROL_POLICY"
    policy_json = replace(var.scp_json, "\"Resource\":\"*\",\"Condition\":{\"ArnNotLike\":{\"aws:PrincipalArn\":\"arn:aws:iam::*:", "\"Resource\":\"*\",\"Condition\":{\"ArnNotLike\":{\"aws:PrincipalArn\":\"arn:aws:iam::444444444444:")
    probes      = var.scp_probes
  }

  assert {
    condition     = output.mismatches == tolist(["pab_prod_operator"])
    error_message = "the prod operator probe is caught being denied (got: ${join(", ", output.mismatches)})"
  }
}

# No self-exemption: the role cannot change itself, so envs/prod-access could never be re-applied once the SCP binds prod.
run "model_broken_without_the_self_exemption" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    policy_type = "SERVICE_CONTROL_POLICY"
    policy_json = replace(var.scp_json, "\"Resource\":\"arn:aws:iam::*:role/OrganizationAccountAccessRole\",\"Condition\":{\"ArnNotLike\":{\"aws:PrincipalArn\":\"arn:aws:iam::*:role/OrganizationAccountAccessRole\"}}", "\"Resource\":\"arn:aws:iam::*:role/OrganizationAccountAccessRole\"")
    probes      = var.scp_probes
  }

  assert {
    condition     = output.mismatches == tolist(["self_attach", "self_put_policy", "self_update_trust"])
    error_message = "the role's own updates are caught being denied (got: ${join(", ", output.mismatches)})"
  }
}

# No UpdateAssumeRolePolicy: an administrator rewrites the role's trust, assumes it and passes the public-access-block deny.
run "model_broken_without_update_assume_role_policy" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    policy_type = "SERVICE_CONTROL_POLICY"
    policy_json = replace(var.scp_json, "\"iam:UpdateAssumeRolePolicy\",", "")
    probes      = var.scp_probes
  }

  assert {
    condition     = output.mismatches == tolist(["legacy_admin_update_trust", "sso_admin_update_trust", "zuz_deploy_update_trust"])
    error_message = "every trust rewrite is caught being allowed (got: ${join(", ", output.mismatches)})"
  }
}

# T-1531 (O6): github_repository_subject is the exact immutable `repo` claim, `<owner>@<id>/<repo>@<id>`, naming the same repository
# as github_repository. envs/shared refuses the plain name and another repository's claim at plan time, before any role is rendered.
run "shared_refuses_a_plain_repository_subject" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    github_repository_subject = "acme/club"
  }

  expect_failures = [var.github_repository_subject]
}

run "shared_refuses_another_repository_s_subject" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    github_repository         = "other/club"
    github_repository_subject = "acme@7/club@9"
  }

  expect_failures = [var.github_repository_subject]
}
