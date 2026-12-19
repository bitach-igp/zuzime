# club-shared: Organization management, ECR, Route 53, CI OIDC role, org CloudTrail, Security
# Hub and the vault-locked backup destination. No workloads run here.

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.shared_account_id]
  default_tags {
    tags = {
      Project     = "zuz"
      Environment = "shared"
      ManagedBy   = "terraform"
    }
  }
}

# T-1317: the locked backup vault and its key live in var.locked_vault_region (eu-central-1), not club-shared's region. Every other
# resource of this root stays in var.region.
provider "aws" {
  alias               = "vault"
  region              = var.locked_vault_region
  allowed_account_ids = [var.shared_account_id]
  default_tags {
    tags = {
      Project     = "zuz"
      Environment = "shared"
      ManagedBy   = "terraform"
    }
  }
}
# T-1319: the release repositories' replica lives in var.ecr_replica_region (eu-west-1), where staging and prod run.
provider "aws" {
  alias               = "ecr_replica"
  region              = var.ecr_replica_region
  allowed_account_ids = [var.shared_account_id]
  default_tags {
    tags = {
      Project     = "zuz"
      Environment = "shared"
      ManagedBy   = "terraform"
    }
  }
}

data "aws_partition" "current" {}

locals {
  # T-1305: staging is created here; prod is the existing account, passed as var.prod_account_id (never typed into a .tf file) and
  # read from that variable everywhere, whether or not it has joined the organization yet.
  account_ids      = merge({ for k, a in aws_organizations_account.member : k => a.id }, { prod = var.prod_account_id })
  deploy_role_arns = { for k, id in local.account_ids : k => "arn:${data.aws_partition.current.partition}:iam::${id}:role/zuz-deploy" }
  member_ids       = values(local.account_ids)
  # module.ecr's pull accounts: release images by staging and prod, previews by staging alone.
  release_pull_account_ids = [local.account_ids["staging"], local.account_ids["prod"]]
  preview_pull_account_ids = [local.account_ids["staging"]]
  # T-0094: staging's read-only plan role (created by envs/staging), the only role the plan role may assume.
  staging_plan_role_arn = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["staging"]}:role/zuz-plan"
  # T-0076: staging's zuz-deploy-record (created by envs/staging, T-0089), composed so it need not exist yet: only the staging-deploy
  # role may assume it.
  staging_record_role_arn = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["staging"]}:role/zuz-deploy-record"
  # T-1306: the operator role in any member account (staging's Organizations-created one, prod's from T-1311), by name.
  operator_role_arn_pattern = "arn:${data.aws_partition.current.partition}:iam::*:role/OrganizationAccountAccessRole"

  # T-0086: the two CI roles that push images, composed from the account id and the role name rather than read from module.oidc,
  # because module.oidc takes the repositories' ARNs (a cycle otherwise). The outputs release_role_arn and ci_role_arn fail the plan
  # if module.oidc's roles ever differ from these. Both names are passed to module.oidc, so they cannot drift apart.
  ci_role_name      = "zuz-github-ci"
  release_role_name = "zuz-github-release"
  ci_role_arn       = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/${local.ci_role_name}"
  release_role_arn  = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/${local.release_role_name}"
  # T-1482: the standing preview's role (preview-app.yml on main), composed the same way. T-1534: it pushes the standing repositories
  # (zuz-preview-standing/<app>) alone and is no pusher of zuz-preview/*; zuz-github-ci, which every pull-request job holds, pushes
  # zuz-preview/* alone and no standing repository, so no pull request can plant the standing-<sha> image the standing deploy runs.
  preview_app_role_name     = "zuz-github-preview-app"
  preview_app_role_arn      = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/${local.preview_app_role_name}"
  preview_pusher_role_arns  = [local.ci_role_arn]
  standing_pusher_role_arns = [local.preview_app_role_arn]
  # Every CI role (zuz-github-ci, -ci-prod, -plan, -staging-deploy, -release) and any later zuz-* role in club-shared: denied the
  # repository-admin actions (policy, lifecycle, mutability, deletion). The identity that applies this root must NEVER be named zuz-*
  # (module.ecr fails the plan if it is): it would lock itself out of the repositories (docs/setup/release.md).
  denied_admin_principal_pattern = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/zuz-*"
  # Who may pull (module.ecr narrows each repository's pull Allow to these): release images by staging's and prod's ECS task execution
  # roles (modules/ecs-service and modules/migrate-task name them <zuz-env>-<service>-execution) and the prod pipeline's verify build;
  # preview images by the preview stacks' execution roles (zuz-preview-<pr>-<service>-execution) in staging only, never by prod.
  prod_pipeline_verify_role_arn = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["prod"]}:role/zuz-prod-pipeline-verify"
  release_pull_principal_patterns = [
    "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["staging"]}:role/zuz-staging-*-execution",
    "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["prod"]}:role/zuz-prod-*-execution",
    local.prod_pipeline_verify_role_arn,
  ]
  # T-1282: the verify build alone may also describe release images (ecr:DescribeImages, for Verify's "all five images exist"); the
  # execution roles only pull. module.ecr refuses a describe pattern that is not a release pull pattern.
  release_describe_principal_patterns = [local.prod_pipeline_verify_role_arn]
  preview_pull_principal_patterns = [
    "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["staging"]}:role/zuz-preview-*-execution",
  ]
  # T-0078: the prod pipeline's deploy build and starter roles (T-0084's default names), composed from prod's account id exactly as
  # deploy_role_arns["prod"] is, so they need not exist at plan time. The prod CI role trusts the first alone; the handoff role may
  # assume the second alone.
  prod_pipeline_deploy_role_arn  = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["prod"]}:role/zuz-prod-pipeline-deploy"
  prod_pipeline_starter_role_arn = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["prod"]}:role/zuz-prod-pipeline-start"
  # T-0087: the release record, one String parameter per release tag in club-shared (release.yml's record job writes it). Composed
  # from this root's region and account, so the module names neither.
  release_record_parameter_arn = "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${var.shared_account_id}:parameter/zuz/release/images/*"
}

# ---- Organization ------------------------------------------------------------------------------

resource "aws_organizations_organization" "this" {
  feature_set = "ALL"
  aws_service_access_principals = [
    "cloudtrail.amazonaws.com",
    "securityhub.amazonaws.com",
    "backup.amazonaws.com",
    "sso.amazonaws.com",
  ]
  # T-1271: resource control policies beside SCPs (enabling them attaches AWS's RCPFullAWSAccess everywhere, which changes nothing).
  enabled_policy_types = ["SERVICE_CONTROL_POLICY", "RESOURCE_CONTROL_POLICY"]
}

resource "aws_organizations_account" "member" {
  for_each = var.member_accounts

  name                       = each.value.name
  email                      = each.value.email
  role_name                  = "OrganizationAccountAccessRole"
  iam_user_access_to_billing = "DENY"
  close_on_deletion          = false
  tags                       = { Environment = each.key }

  # T-1366: CreateAccount fails with AWSOrganizationsNotInUseException until the organization exists; nothing else here orders it.
  depends_on = [aws_organizations_organization.this]

  lifecycle {
    ignore_changes = [role_name]
  }
}

# T-1305: prod is NOT created here. It is the existing account (it also runs legacy systems) and joins the organization by invitation
# (README "Bootstrap order"). Before the invitation is accepted (prod_account_joined false, the first apply) nothing of prod is planned
# beyond the ARNs composed from var.prod_account_id; once joined, the account is imported and kept, never changed or destroyed.
resource "terraform_data" "prod_account_guard" {
  input = var.prod_account_id

  lifecycle {
    precondition {
      condition     = var.prod_account_id != var.shared_account_id && !contains([for a in aws_organizations_account.member : a.id], var.prod_account_id)
      error_message = "prod_account_id must be the existing prod account: not club-shared (shared_account_id) and not a member account created here (staging)."
    }
  }
}

# Adopted by a one-time `terraform import` (README "Bootstrap order", step 3), NOT an import block: Terraform 1.9.8 allows import
# blocks only in the root module, and every envs/shared tftest loads this root as a module (T-1305 deviation). The plan after the import
# must show no `will be created` for this resource; if it ever did, CreateAccount would refuse prod_account_email, the legacy account's
# root e-mail (EMAIL_ALREADY_EXISTS), so no second prod account can be made.
# NEVER destroy: for an invited account, a destroy or a replacement removes it from the organization. name, email, role_name and
# iam_user_access_to_billing are ignored (the account is not ours to rename, and a changed email or billing setting would plan a
# replacement); so are tags (default_tags would otherwise tag the legacy account on import). To stop managing it, use a `removed`
# block with `lifecycle { destroy = false }`, never a plain deletion of this block.
resource "aws_organizations_account" "prod" {
  count = var.prod_account_joined ? 1 : 0

  name              = "club-prod"
  email             = var.prod_account_email
  close_on_deletion = false

  # T-1366: an account joins an organization that exists.
  depends_on = [aws_organizations_organization.this]

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [name, email, role_name, iam_user_access_to_billing, tags, tags_all]

    postcondition {
      condition     = self.id == var.prod_account_id
      error_message = "the imported prod account's id differs from prod_account_id."
    }
  }
}

data "aws_iam_policy_document" "scp" {
  statement {
    sid       = "DenyLeavingOrganization"
    effect    = "Deny"
    actions   = ["organizations:LeaveOrganization"]
    resources = ["*"]
  }

  statement {
    sid    = "ProtectAuditTrailAndGuardrails"
    effect = "Deny"
    actions = [
      "cloudtrail:StopLogging",
      "cloudtrail:DeleteTrail",
      "cloudtrail:UpdateTrail",
      "securityhub:DisableSecurityHub",
      "backup:DeleteBackupVaultLockConfiguration",
    ]
    resources = ["*"]
  }

  # T-1306: the account public-access block may be set only by the operator role that applies envs/staging and envs/prod
  # (Organizations-created in staging, T-1311's in prod; README "Bootstrap order", step 4). zuz-deploy's CI applies only read it.
  statement {
    sid       = "ProtectAccountPublicAccessBlock"
    effect    = "Deny"
    actions   = ["s3:PutAccountPublicAccessBlock"]
    resources = ["*"]
    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values   = [local.operator_role_arn_pattern]
    }
  }

  # T-1306: that exemption is only as strong as the role it names, so only the role may change itself: a principal with IAM write
  # rights in a bound account (a legacy administrator in prod, an Identity Center administrator in staging) cannot rewrite its trust,
  # assume it and pass the deny above. Organizations' creation of the role in a new account is a service action from the management
  # account, which SCPs do not bind. Prod's role is created by T-1311's first apply BEFORE this SCP binds prod; after that every
  # re-apply of envs/prod-access runs as the role itself (docs/setup/release.md).
  statement {
    sid    = "ProtectOrganizationAccessRole"
    effect = "Deny"
    actions = [
      "iam:CreateRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
      "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole",
      "iam:DeleteRole", "iam:UpdateRole",
    ]
    resources = [local.operator_role_arn_pattern]
    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values   = [local.operator_role_arn_pattern]
    }
  }

  statement {
    sid    = "DenyRegionsOutsideAllowList"
    effect = "Deny"
    not_actions = [
      "a4b:*", "access-analyzer:*", "account:*", "acm:*", "aws-marketplace:*", "aws-portal:*",
      "budgets:*", "ce:*", "cloudfront:*", "cur:*", "globalaccelerator:*", "health:*", "iam:*",
      "kms:*", "organizations:*", "pricing:*", "route53:*", "route53domains:*", "s3:GetAccountPublicAccessBlock",
      "s3:ListAllMyBuckets", "shield:*", "sso:*", "sts:*", "support:*", "tag:*", "trustedadvisor:*",
      "waf:*", "wafv2:*",
    ]
    resources = ["*"]
    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestedRegion"
      values   = var.allowed_regions
    }
  }

  # T-0089 (T-0076 decision (c)): staging's deploy record, which the prod soak gate reads, may be written only by staging's
  # zuz-deploy-record, whatever any other principal's IAM policies say (OrganizationAccountAccessRole and zuz-deploy included). The
  # exemption names the staging member account's id, so a role of that name in another account is not exempt. An SCP does not bind
  # service-linked roles (nor this management account). A stale deploy-in-progress marker is therefore cleared only by a successful
  # staging deploy, or by the audited recovery in docs/setup/deploy.md (T-0090): relax this statement by reviewed pull request, delete
  # the marker, revert.
  # CUT-OVER: present only when var.staging_deploy_cutover is true (T-0090 flips it): before that deploy.yml still writes the record as
  # staging's zuz-deploy, which this statement would refuse.
  dynamic "statement" {
    for_each = var.staging_deploy_cutover ? ["ProtectStagingDeployRecord"] : []
    content {
      sid    = statement.value
      effect = "Deny"
      actions = [
        "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
        "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
      ]
      resources = [
        "arn:${data.aws_partition.current.partition}:ssm:*:*:parameter/zuz/staging/deployed-*",
        "arn:${data.aws_partition.current.partition}:ssm:*:*:parameter/zuz/staging/deploy-in-progress*",
      ]
      condition {
        test     = "ArnNotEquals"
        variable = "aws:PrincipalArn"
        values   = [local.staging_record_role_arn]
      }
    }
  }
}

resource "aws_organizations_policy" "guardrails" {
  name        = "zuz-guardrails"
  description = "Region allow-list, audit-trail protection, no leaving the Organization"
  type        = "SERVICE_CONTROL_POLICY"
  content     = data.aws_iam_policy_document.scp.json

  # T-1366: the policy type is enabled by the organization (enabled_policy_types), so it is created after it.
  depends_on = [aws_organizations_organization.this]

  lifecycle {
    precondition {
      condition     = contains(var.allowed_regions, var.region)
      error_message = "allowed_regions must include region, club-shared's own region."
    }
    precondition {
      condition     = length(data.aws_iam_policy_document.scp.json) <= 5120
      error_message = "zuz-guardrails exceeds the 5,120-character SCP limit (whitespace counts)."
    }
  }
}

# T-1306: never the organization root, which would bind prod (legacy systems) the moment it accepts the invitation, and any account
# that joins later. Staging always; prod only once T-1316's audit and a before-and-after prod plan clear it. An account created or
# invited later is not bound until it gets its own attachment. No `moved` from the old root attachment: envs/shared was never applied,
# so no state holds it.
resource "aws_organizations_policy_attachment" "guardrails_staging" {
  policy_id = aws_organizations_policy.guardrails.id
  target_id = local.account_ids["staging"]
}

resource "aws_organizations_policy_attachment" "guardrails_prod" {
  count     = var.attach_region_scp_to_prod ? 1 : 0
  policy_id = aws_organizations_policy.guardrails.id
  target_id = var.prod_account_id

  lifecycle {
    precondition {
      condition     = var.prod_account_joined
      error_message = "attach_region_scp_to_prod needs prod_account_joined: prod must be in the organization (and imported) first."
    }
  }
}

# ---- T-1271: no staging zuz-* role trusts a principal outside the organization (RCP) ------------------------------------------
# T-0039 lets staging's zuz-deploy (which every pull-request preview job reaches) create a zuz-* role only with zuz-deploy-boundary,
# but IAM has no condition key on a trust policy's principals: a preview could create a bounded role with broad permissions that
# trusts an account outside the organization, or an identity provider, lasting access to staging outside GitHub. A resource control
# policy on the staging member account refuses the assume itself, whatever the role's trust says:
#   - sts:AssumeRole by a principal outside the organization, AWS service principals left alone (AWS's data-perimeter example
#     EnforceOrgIdentities). sts:TagSession and sts:SetSourceIdentity are not listed: STS authorizes them only within an assume call,
#     which this Deny already refuses.
#   - sts:AssumeRoleWithWebIdentity and sts:AssumeRoleWithSAML outright. No staging role is federated: every GitHub OIDC role is in
#     club-shared (modules/oidc), staging has no OIDC provider and zuz-deploy cannot create one; Identity Center's roles are
#     AWSReservedSSO_* and its SAML provider serves the Client VPN only. zuz-deploy may create saml-provider/zuz-*, hence the SAML Deny.
# Not gated on staging_deploy_cutover: every staging role a workflow reaches is assumed by a club-shared role session (inside the
# organization), and RCPs bind neither club-shared (the management account) nor service-linked roles. Out of scope: prod's roles,
# roles not named zuz-* (zuz-deploy may create no other). T-1298 closes the service principal used as a confused deputy: a third
# statement denies sts:AssumeRole by an AWS service whose request carries aws:SourceAccount (the Null key) and an aws:SourceOrgID
# other than the organization's, AWS's documented confused-deputy sample (IAM user guide, "The confused deputy problem"). A service
# that sends no aws:SourceAccount is exempt, so integrations that do not set it keep working; one that sends it without an
# aws:SourceOrgID is denied (the sample relies on AWS populating it for organization members). tests/shared-external-trust.tftest.hcl.
locals {
  staging_zuz_role_arns = "arn:${data.aws_partition.current.partition}:iam::${local.account_ids["staging"]}:role/zuz-*"
}

data "aws_iam_policy_document" "staging_external_trust" {
  statement {
    sid       = "DenyAssumeRoleOutsideOrganization"
    effect    = "Deny"
    actions   = ["sts:AssumeRole"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:PrincipalOrgID"
      values   = [aws_organizations_organization.this.id]
    }
    condition {
      test     = "BoolIfExists"
      variable = "aws:PrincipalIsAWSService"
      values   = ["false"]
    }
  }

  # T-1298: AWS's confused-deputy sample. All three conditions must hold to deny: a service principal, a request that carries
  # aws:SourceAccount (Null false: services that do not send it are exempt), and an aws:SourceOrgID other than ours. Null tests
  # aws:SourceAccount, not aws:SourceOrgID, so a source account outside any organization is still caught. StringNotEqualsIfExists is
  # true when the key is absent: a call with aws:SourceAccount and no aws:SourceOrgID is DENIED. It relies on AWS populating
  # aws:SourceOrgID whenever it sends aws:SourceAccount for an organization member (AWS's sample does the same).
  statement {
    sid       = "DenyServiceAssumeRoleFromOutsideOrganization"
    effect    = "Deny"
    actions   = ["sts:AssumeRole"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:PrincipalIsAWSService"
      values   = ["true"]
    }
    condition {
      test     = "Null"
      variable = "aws:SourceAccount"
      values   = ["false"]
    }
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:SourceOrgID"
      values   = [aws_organizations_organization.this.id]
    }
  }

  statement {
    sid       = "DenyFederation"
    effect    = "Deny"
    actions   = ["sts:AssumeRoleWithWebIdentity", "sts:AssumeRoleWithSAML"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

resource "aws_organizations_policy" "staging_external_trust" {
  name        = "zuz-staging-external-trust"
  description = "No staging zuz-* role may be assumed from outside the organization or through federation (T-1271)"
  type        = "RESOURCE_CONTROL_POLICY"
  # Depends on aws_organizations_organization.this through the organization id, so RCPs are enabled first.
  content = data.aws_iam_policy_document.staging_external_trust.json
}

# The staging member account alone: prod's roles are a separate follow-up.
resource "aws_organizations_policy_attachment" "staging_external_trust" {
  policy_id = aws_organizations_policy.staging_external_trust.id
  target_id = local.account_ids["staging"]
}

# ---- T-1301: the same RCP on prod's zuz-* roles, behind attach_rcp_to_prod ----------------------------------------------------
# Prod's roles accept sts:AssumeRole from outside the organization, limited only by each trust policy; T-1271's RCP binds staging alone.
# Prod is an existing account that also runs legacy systems and has not joined the organization (T-1305), so, as T-1316 does for the
# guardrail SCP, the policy is created always (unattached it binds nothing) and the attachment waits for the owner's gate after the
# before-and-after plan (docs/setup/prod-legacy.md, Part 4). An account outside the organization takes no policy: the gate needs
# prod_account_joined.
#
# Step 0 (the inventory, docs/setup/release.md "Prod's external-trust RCP", specs/tasks/T-1301.md; tests/shared-external-trust.tftest.hcl
# reads the code and fails when it drifts): every prod zuz-* role is assumed either from inside the organization (a club-shared role
# session: zuz-github-ci-prod to zuz-deploy, zuz-github-prod-handoff to zuz-prod-pipeline-start, Identity Center sessions to
# zuz-break-glass) or by one of six AWS service principals (backup, monitoring.rds, ecs-tasks, vpc-flow-logs, codebuild, codepipeline).
# No role is federated, and none is assumed from an account outside the organization. So the exceptions are the service principals and
# nothing else: no role is exempt by name. zuz-break-glass matches zuz-* and is deliberately not exempt: its only assumers are club-shared
# sessions, which this RCP admits, so it stays reachable from inside the organization and refused from outside (probes in the test).
# OrganizationAccountAccessRole (envs/prod-access) and every legacy role are not zuz-*, so the RCP never names them. Step 0 asks that no
# legacy role is named zuz-*: the owner confirms it in prod before the gate (the audit in docs/setup/prod-legacy.md lists the roles).
#
# Same three statements as staging's (T-1271, T-1298), on prod's role/zuz-*. Limits: AWS caps an RCP at 5,120 characters (a precondition
# below; the rendering is about 1,200) and attaches at most 5 RCPs to one account, RCPFullAWSAccess included (this adds one: 2 of 5).
locals {
  prod_zuz_role_arns = "arn:${data.aws_partition.current.partition}:iam::${var.prod_account_id}:role/zuz-*"
}

data "aws_iam_policy_document" "prod_external_trust" {
  statement {
    sid       = "DenyAssumeRoleOutsideOrganization"
    effect    = "Deny"
    actions   = ["sts:AssumeRole"]
    resources = [local.prod_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:PrincipalOrgID"
      values   = [aws_organizations_organization.this.id]
    }
    condition {
      test     = "BoolIfExists"
      variable = "aws:PrincipalIsAWSService"
      values   = ["false"]
    }
  }

  # T-1298's confused-deputy sample (see staging_external_trust): a service principal, a request that carries aws:SourceAccount, and an
  # aws:SourceOrgID other than ours. A service that sends no aws:SourceAccount (Backup, RDS monitoring may not) is exempt. A service
  # call carrying aws:SourceAccount but no aws:SourceOrgID is denied (StringNotEqualsIfExists is true for an absent key), even from
  # prod's own account: it relies on AWS populating aws:SourceOrgID for organization members. Evidence before the gate: release.md.
  statement {
    sid       = "DenyServiceAssumeRoleFromOutsideOrganization"
    effect    = "Deny"
    actions   = ["sts:AssumeRole"]
    resources = [local.prod_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:PrincipalIsAWSService"
      values   = ["true"]
    }
    condition {
      test     = "Null"
      variable = "aws:SourceAccount"
      values   = ["false"]
    }
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:SourceOrgID"
      values   = [aws_organizations_organization.this.id]
    }
  }

  # No prod role is federated (step 0): the GitHub OIDC roles are in club-shared, Identity Center signs in to AWSReservedSSO_* roles,
  # and the SAML provider zuz-deploy may create serves the Client VPN only.
  statement {
    sid       = "DenyFederation"
    effect    = "Deny"
    actions   = ["sts:AssumeRoleWithWebIdentity", "sts:AssumeRoleWithSAML"]
    resources = [local.prod_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

resource "aws_organizations_policy" "prod_external_trust" {
  name        = "zuz-prod-external-trust"
  description = "No prod zuz-* role may be assumed from outside the organization or through federation (T-1301)"
  type        = "RESOURCE_CONTROL_POLICY"
  # Depends on aws_organizations_organization.this through the organization id, so RCPs are enabled first.
  content = data.aws_iam_policy_document.prod_external_trust.json

  lifecycle {
    precondition {
      condition     = length(data.aws_iam_policy_document.prod_external_trust.json) <= 5120
      error_message = "zuz-prod-external-trust exceeds the 5,120-character RCP limit (whitespace counts)."
    }
  }
}

resource "aws_organizations_policy_attachment" "prod_external_trust" {
  count     = var.attach_rcp_to_prod ? 1 : 0
  policy_id = aws_organizations_policy.prod_external_trust.id
  target_id = var.prod_account_id

  lifecycle {
    precondition {
      condition     = var.prod_account_joined
      error_message = "attach_rcp_to_prod needs prod_account_joined: prod must be in the organization (and imported) first."
    }
  }
}

# ---- account-wide S3 guard and log bucket ------------------------------------------------------

resource "aws_s3_account_public_access_block" "this" {
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

module "logs_bucket" {
  source = "../../modules/log-bucket"
  name   = "zuz-shared-logs-${var.shared_account_id}"
}

# ---- KMS ---------------------------------------------------------------------------------------

module "kms_ecr" {
  source      = "../../modules/kms"
  name        = "zuz-shared-ecr"
  description = "Container images in ECR"
}

module "kms_audit" {
  source             = "../../modules/kms"
  name               = "zuz-shared-audit"
  description        = "Organization CloudTrail logs in S3 and CloudWatch"
  service_principals = ["cloudtrail.amazonaws.com", "logs.${var.region}.amazonaws.com"]
}

module "kms_backup" {
  source            = "../../modules/kms"
  name              = "zuz-shared-backup"
  description       = "Cross-account backup copies in the locked vault"
  cross_account_ids = local.member_ids

  # T-1343: off by default (T-1331's broad statement). backup and rds in the key's own region, which is the copy destination's region
  # (var.locked_vault_region); Step 0 in modules/kms/main.tf. The owner confirms them from a completed copy job's CloudTrail events.
  cross_account_narrow       = var.kms_backup_cross_account_narrow
  cross_account_via_services = [for svc in ["backup", "rds"] : "${svc}.${var.locked_vault_region}.amazonaws.com"]

  # T-1317: in the locked vault's region, so a copy made in that region can be encrypted with it. The key policy names the member
  # accounts (the same set as the vault policy); the AWS docs do not say whether the source's backup role or its root is needed (T-1317 PR).
  providers = { aws = aws.vault }
}

module "kms_ecr_replica" {
  source      = "../../modules/kms"
  name        = "zuz-shared-ecr"
  description = "Container images in the ECR replica"

  # T-1319: a key in the replica region encrypts the replica repositories.
  providers = { aws = aws.ecr_replica }
}

# ---- ECR ---------------------------------------------------------------------------------------

# T-0086 (T-0075's module): release repositories zuz/<app>, pushable only by zuz-github-release (release.yml on main), and pull-request
# preview repositories zuz-preview/<app>, pushable only by zuz-github-ci (preview.yml), and (T-1534) the standing preview's repositories
# zuz-preview-standing/<app>, pushable only by zuz-github-preview-app (preview-app.yml on main). Each repository's own policy denies the push to
# every other principal and the admin actions to every role/zuz-*, so a later, broader identity grant cannot reopen either. Release
# images are kept forever; previews expire after 14 days. Pull: local.release_pull_principal_patterns, local.preview_pull_principal_patterns;
# describe (release only, T-1282): local.release_describe_principal_patterns.
module "ecr" {
  source = "../../modules/ecr-repositories"

  release_apps = var.ecr_repositories
  preview_apps = var.preview_ecr_repositories
  # T-1534: the same app list as the previews (preview-app.yml builds api and worker), in repositories of their own with their own pusher.
  standing_apps = var.preview_ecr_repositories
  kms_key_arn   = module.kms_ecr.key_arn

  release_pull_account_ids        = local.release_pull_account_ids
  release_pull_principal_patterns = local.release_pull_principal_patterns
  # T-1282: release repositories only; previews are never described from another account.
  release_describe_principal_patterns = local.release_describe_principal_patterns
  preview_pull_account_ids            = local.preview_pull_account_ids
  preview_pull_principal_patterns     = local.preview_pull_principal_patterns

  release_pusher_role_arns       = [local.release_role_arn]
  preview_pusher_role_arns       = local.preview_pusher_role_arns
  standing_pusher_role_arns      = local.standing_pusher_role_arns
  denied_admin_principal_pattern = local.denied_admin_principal_pattern
}

# T-1319: the release repositories replicate to var.ecr_replica_region, where staging and prod run, so they pull in their own region
# (through the VPC's ECR endpoints, not the NAT) and a deploy does not depend on us-east-1. The replica repositories are created here
# first, by a second module.ecr on aws.ecr_replica: same pull, describe, push Deny, admin Deny and immutability as the source, so replication
# never creates a repository without them. Replication writes as the registry's replication service-linked role, which module.ecr_replica
# alone excepts, for ecr:ReplicateImage only. The filter is the release prefix: zuz-preview/* is not replicated. Images keep their digests.
locals {
  ecr_release_prefix       = "zuz"
  ecr_replication_role_arn = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication"
}

module "ecr_replica" {
  source    = "../../modules/ecr-repositories"
  providers = { aws = aws.ecr_replica }

  release_apps   = var.ecr_repositories
  preview_apps   = []
  release_prefix = local.ecr_release_prefix
  kms_key_arn    = module.kms_ecr_replica.key_arn

  release_pull_account_ids            = local.release_pull_account_ids
  release_pull_principal_patterns     = local.release_pull_principal_patterns
  release_describe_principal_patterns = local.release_describe_principal_patterns
  preview_pull_account_ids            = []
  preview_pull_principal_patterns     = []

  release_pusher_role_arns       = [local.release_role_arn]
  preview_pusher_role_arns       = []
  replication_principal_arns     = [local.ecr_replication_role_arn]
  denied_admin_principal_pattern = local.denied_admin_principal_pattern
}

resource "aws_ecr_replication_configuration" "this" {
  replication_configuration {
    rule {
      destination {
        region      = var.ecr_replica_region
        registry_id = var.shared_account_id
      }
      repository_filter {
        filter      = "${local.ecr_release_prefix}/"
        filter_type = "PREFIX_MATCH"
      }
    }
  }

  lifecycle {
    precondition {
      condition     = contains(var.allowed_regions, var.ecr_replica_region) && var.ecr_replica_region != var.region
      error_message = "ecr_replica_region must be one of allowed_regions and differ from region (club-shared's own)."
    }
  }

  depends_on = [module.ecr_replica]
}

# Enhanced scanning (T-0049): Amazon Inspector scans every image in the registry when it is pushed (the rule is
# SCAN_ON_PUSH; a CONTINUOUS_SCAN rule would also rescan as new advisories appear, a later choice). The release
# workflow waits for that scan and fails on a critical finding that has a fix. Enhanced scanning is a registry
# setting and replaces the repositories' basic `scan_on_push` (kept in module.ecr, so the repositories fall back to
# basic scanning if this is ever removed). The filter zuz/* does not match zuz-preview/*: previews get no Inspector scan (T-0075).
resource "aws_inspector2_enabler" "ecr" {
  account_ids    = [var.shared_account_id]
  resource_types = ["ECR"]
}

resource "aws_ecr_registry_scanning_configuration" "this" {
  scan_type = "ENHANCED"

  rule {
    scan_frequency = "SCAN_ON_PUSH"
    repository_filter {
      filter      = "zuz/*"
      filter_type = "WILDCARD"
    }
  }

  depends_on = [aws_inspector2_enabler.ecr]
}

# ---- Route 53 ----------------------------------------------------------------------------------

resource "aws_route53_zone" "root" {
  name    = var.root_domain
  comment = "Zuz public zone; records are written by env roots through the CI role"
}

module "mail_records" {
  source                 = "../../modules/mail-records"
  zone_id                = aws_route53_zone.root.zone_id
  domain                 = var.root_domain
  dmarc_policy           = var.dmarc_policy
  dmarc_report_address   = var.dmarc_report_address
  dkim                   = var.postmark_dkim
  spf_includes           = var.spf_includes
  mx_records             = var.mx_records
  apex_txt_verifications = var.apex_txt_verifications
  extra_dkim             = var.extra_dkim
  ses_identities         = var.ses_identities
  caa_report_address     = var.caa_report_address
}

# T-1153: the Amazon SES identities of the environments; the zone holds their DKIM CNAMEs and MAIL FROM records. Each environment root
# (ses_enabled = true) outputs ses_identity; paste that object under its key here and apply, then SES verifies the domain.
variable "ses_identities" {
  description = "SES identity DNS by environment (staging, prod): domain, region, mail_from_domain and the three dkim_tokens, as the environment's ses_identity output prints them. Empty writes no SES record."
  type = map(object({
    domain           = string
    region           = string
    mail_from_domain = string
    dkim_tokens      = list(string)
  }))
  default = {}
}

resource "aws_route53_query_log" "root" {
  zone_id                  = aws_route53_zone.root.zone_id
  cloudwatch_log_group_arn = aws_cloudwatch_log_group.dns.arn
  depends_on               = [aws_cloudwatch_log_resource_policy.dns]
}

resource "aws_cloudwatch_log_group" "dns" {
  name              = "/aws/route53/${var.root_domain}"
  retention_in_days = 90
  kms_key_id        = module.kms_audit.key_arn
}

data "aws_iam_policy_document" "dns_logs" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.dns.arn}:*"]
    principals {
      type        = "Service"
      identifiers = ["route53.amazonaws.com"]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "dns" {
  policy_name     = "route53-query-logging"
  policy_document = data.aws_iam_policy_document.dns_logs.json
}

# ---- CI role (GitHub OIDC) ---------------------------------------------------------------------

data "aws_s3_bucket" "state" {
  bucket = var.state_bucket_name
}

data "aws_dynamodb_table" "lock" {
  name = var.lock_table_name
}

data "aws_kms_alias" "state" {
  name = "alias/zuz-terraform-state"
}

# Declared here rather than in variables.tf so T-0078 stays within its card's files.
variable "prod_pipeline_cutover" {
  description = "CUT-OVER (T-0078). false (default): zuz-github-ci-prod trusts nobody (T-0074). true: it trusts the prod pipeline's deploy build role alone. Set true only once envs/prod-pipeline, with T-1302, is applied; false is the back-out (docs/setup/release.md, \"Prod pipeline roles\")."
  type        = bool
  default     = false
}

# Six roles (T-0070, T-0094, T-0076, T-0086, T-0078): zuz-github-ci for deploy.yml's verify job on main, pull-request previews and
# deploy-web.yml on staging (assumes staging's zuz-deploy only; preview state only; pushes only zuz-preview/*, reads zuz/*),
# zuz-github-release for release.yml on main (the only role that pushes zuz/*; no role to assume, no state),
# zuz-github-staging-deploy for deploy.yml on environment:staging from main alone (assumes staging's zuz-deploy and zuz-deploy-record,
# writes staging's state), zuz-github-ci-prod (not a GitHub role: after the cut-over it trusts the prod pipeline's deploy build alone, T-0078),
# zuz-github-prod-handoff (release.yml on main; may only assume the pipeline's starter role, T-0078) and zuz-github-plan
# (terraform-plan.yml on pull requests, read-only).
# The non-prod and staging-deploy roles may change DNS records only under staging.<root_domain>: staging's `domain` must stay there
# (docs/setup/release.md).
module "oidc" {
  source                    = "../../modules/oidc"
  github_repository         = var.github_repository
  github_repository_subject = var.github_repository_subject
  role_name                 = local.ci_role_name
  assumable_role_arns       = [local.deploy_role_arns["staging"]]
  # T-1482: preview-app.yml on main runs as its own role (the standing preview API): the second preview pusher, its own state object
  # preview/app.tfstate (the non-prod role's keys are preview/pr-*), staging's zuz-deploy and the one name preview.<staging domain>.
  preview_app_role_name = local.preview_app_role_name
  prod_deploy_role_arn  = local.deploy_role_arns["prod"]
  staging_domain        = "staging.${var.root_domain}"
  hosted_zone_arns      = [aws_route53_zone.root.arn]
  state_bucket_arn      = data.aws_s3_bucket.state.arn
  state_lock_table_arn  = data.aws_dynamodb_table.lock.arn
  state_kms_key_arn     = data.aws_kms_alias.state.target_key_arn

  # T-0094: the read-only plan role (pull_request only) assumes staging's zuz-plan and reads staging's state.
  plan_assumable_role_arn = local.staging_plan_role_arn

  # T-0076: deploy.yml on environment:staging runs as its own role, the only one that may assume staging's zuz-deploy-record.
  staging_record_role_arn            = local.staging_record_role_arn
  staging_deploy_assumable_role_arns = [local.deploy_role_arns["staging"], local.staging_record_role_arn]
  # CUT-OVER (T-0076, T-0089, T-0090). true (the default since T-0090, which moved deploy.yml's staging job to
  # zuz-github-staging-deploy and its record writes to zuz-deploy-record): zuz-github-ci no longer trusts deploy.yml on
  # environment:staging and no longer reaches envs/staging.tfstate, so a pull-request job reaches neither staging's state nor the
  # record role. One switch for this root (var.staging_deploy_cutover also gates the SCP statement ProtectStagingDeployRecord), so the
  # role cut-over and the record deny cannot be flipped apart. Apply it in the order of docs/setup/release.md, "Roll-out of the
  # staging deploy record" (this root first, with no staging deploy running); -var staging_deploy_cutover=false is the back-out.
  staging_deploy_cutover = var.staging_deploy_cutover

  # T-0086: release.yml on main runs as its own role, the only one that may push to the release repositories; the non-prod role pushes
  # only the previews and reads the release repositories.
  release_role_name       = local.release_role_name
  release_repository_arns = values(module.ecr.release_repository_arns)
  preview_repository_arns = values(module.ecr.preview_repository_arns)
  # T-1534: the preview-app role pushes these and nothing of zuz-preview/*.
  standing_repository_arns = values(module.ecr.standing_repository_arns)
  # T-1309: the replica of the release repositories, which deploy.yml's verify job describes (nothing else) before staging rolls.
  release_replica_repository_arns = values(module.ecr_replica.release_repository_arns)

  # T-0087: only the release role writes the release record (create, never overwrite); the non-prod and prod roles read it.
  release_record_parameter_arn = local.release_record_parameter_arn

  # T-0078: the handoff role may only assume the pipeline's starter. CUT-OVER: with prod_pipeline_cutover true the prod CI role
  # trusts the prod pipeline's deploy build alone; until then it trusts nobody (T-0074). Set it only once envs/prod-pipeline, with
  # T-1302, is applied (IAM refuses a trust naming a role that does not exist yet): docs/setup/release.md, "Prod pipeline roles".
  prod_pipeline_cutover          = var.prod_pipeline_cutover
  prod_pipeline_deploy_role_arn  = local.prod_pipeline_deploy_role_arn
  prod_pipeline_starter_role_arn = local.prod_pipeline_starter_role_arn
}

# ---- Organization CloudTrail -------------------------------------------------------------------

resource "aws_s3_bucket" "cloudtrail" {
  bucket = "zuz-org-cloudtrail-${var.shared_account_id}"
}

resource "aws_s3_bucket_public_access_block" "cloudtrail" {
  bucket                  = aws_s3_bucket.cloudtrail.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = module.kms_audit.key_arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_logging" "cloudtrail" {
  bucket        = aws_s3_bucket.cloudtrail.id
  target_bucket = module.logs_bucket.bucket_name
  target_prefix = "s3/cloudtrail/"
}

resource "aws_s3_bucket_lifecycle_configuration" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  rule {
    id     = "retain-seven-years"
    status = "Enabled"
    filter {}
    transition {
      days          = 90
      storage_class = "GLACIER_IR"
    }
    expiration {
      days = 2557
    }
  }
}

data "aws_iam_policy_document" "cloudtrail_bucket" {
  statement {
    sid       = "AWSCloudTrailAclCheck"
    actions   = ["s3:GetBucketAcl"]
    resources = [aws_s3_bucket.cloudtrail.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${var.shared_account_id}:trail/zuz-org"]
    }
  }

  statement {
    sid     = "AWSCloudTrailWrite"
    actions = ["s3:PutObject"]
    resources = [
      "${aws_s3_bucket.cloudtrail.arn}/AWSLogs/${var.shared_account_id}/*",
      "${aws_s3_bucket.cloudtrail.arn}/AWSLogs/${aws_organizations_organization.this.id}/*",
    ]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${var.shared_account_id}:trail/zuz-org"]
    }
  }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.cloudtrail.arn, "${aws_s3_bucket.cloudtrail.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  policy = data.aws_iam_policy_document.cloudtrail_bucket.json
}

resource "aws_cloudwatch_log_group" "cloudtrail" {
  name              = "/zuz/org-cloudtrail"
  retention_in_days = 365
  kms_key_id        = module.kms_audit.key_arn
}

data "aws_iam_policy_document" "cloudtrail_logs_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
  }
}

# CloudTrail creates one log stream per account in the Organization under this group.
data "aws_iam_policy_document" "cloudtrail_logs" {
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.cloudtrail.arn}:*"]
  }
}

resource "aws_iam_role" "cloudtrail_logs" {
  name               = "zuz-org-cloudtrail-logs"
  assume_role_policy = data.aws_iam_policy_document.cloudtrail_logs_trust.json
}

resource "aws_iam_role_policy" "cloudtrail_logs" {
  name   = "write-logs"
  role   = aws_iam_role.cloudtrail_logs.id
  policy = data.aws_iam_policy_document.cloudtrail_logs.json
}

resource "aws_cloudtrail" "org" {
  name                          = "zuz-org"
  s3_bucket_name                = aws_s3_bucket.cloudtrail.id
  is_organization_trail         = true
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  kms_key_id                    = module.kms_audit.key_arn
  cloud_watch_logs_group_arn    = "${aws_cloudwatch_log_group.cloudtrail.arn}:*"
  cloud_watch_logs_role_arn     = aws_iam_role.cloudtrail_logs.arn

  depends_on = [aws_s3_bucket_policy.cloudtrail, aws_organizations_organization.this]
}

# ---- T-1380: pages for AssumeRole of prod's break-glass and access roles, from any region ------------------------------------
# The two EventBridge rules in envs/prod see only STS calls logged in the prod region. This trail is multi-region and includes global
# service events, so its log group carries sts:AssumeRole from every region and the global endpoint. A metric filter and an alarm per role
# page through a topic of club-shared's own (the prod pages topic's policy admits only the prod account). A call in the prod region may
# page twice (the rule and this alarm): accepted, the rules stay as the fast path. The alarm is slower than the rule (log delivery takes
# minutes). The trail covers the organization's accounts: a call made from outside them is not seen.
#
# The topic has a key of its own, scoped to CloudWatch in this account and to these two alarms' name prefix, so module.kms_audit is not widened.
data "aws_iam_policy_document" "shared_pages_key" {
  statement {
    sid       = "AccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:root"]
    }
  }

  statement {
    sid       = "CloudWatchAlarmsUseKey"
    actions   = ["kms:GenerateDataKey*", "kms:Decrypt"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.shared_account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.current.partition}:cloudwatch:${var.region}:${var.shared_account_id}:alarm:zuz-prod-assume-*"]
    }
  }
}

resource "aws_kms_key" "shared_pages" {
  description             = "SNS topic that pages on audit alarms"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.shared_pages_key.json
}

resource "aws_kms_alias" "shared_pages" {
  name          = "alias/zuz-shared-pages"
  target_key_id = aws_kms_key.shared_pages.key_id
}

locals {
  org_trail_alarmed_roles = {
    break_glass_assumed = "zuz-break-glass"
    access_role_assumed = "OrganizationAccountAccessRole"
  }
}

resource "aws_cloudwatch_log_metric_filter" "break_glass_assumed" {
  name           = "zuz-prod-break-glass-assumed"
  log_group_name = aws_cloudwatch_log_group.cloudtrail.name
  pattern        = "{ ($.eventSource = \"sts.amazonaws.com\") && ($.eventName = \"AssumeRole\") && ($.requestParameters.roleArn = \"arn:${data.aws_partition.current.partition}:iam::${var.prod_account_id}:role/${local.org_trail_alarmed_roles.break_glass_assumed}\") }"

  metric_transformation {
    name      = "ProdBreakGlassAssumed"
    namespace = "ZuzAudit"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "access_role_assumed" {
  name           = "zuz-prod-access-role-assumed"
  log_group_name = aws_cloudwatch_log_group.cloudtrail.name
  pattern        = "{ ($.eventSource = \"sts.amazonaws.com\") && ($.eventName = \"AssumeRole\") && ($.requestParameters.roleArn = \"arn:${data.aws_partition.current.partition}:iam::${var.prod_account_id}:role/${local.org_trail_alarmed_roles.access_role_assumed}\") }"

  metric_transformation {
    name      = "ProdAccessRoleAssumed"
    namespace = "ZuzAudit"
    value     = "1"
  }
}

resource "aws_sns_topic" "shared_pages" {
  name              = "zuz-shared-pages"
  kms_master_key_id = aws_kms_key.shared_pages.arn
}

data "aws_iam_policy_document" "shared_pages" {
  statement {
    sid       = "CloudWatchPublish"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.shared_pages.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.shared_account_id]
    }
  }
}

resource "aws_sns_topic_policy" "shared_pages" {
  arn    = aws_sns_topic.shared_pages.arn
  policy = data.aws_iam_policy_document.shared_pages.json
}

# Same pager endpoint as prod's pages topic, supplied at apply. endpoint_auto_confirms false for the reason given in modules/alarms: the
# subscription stays pending until the pager integration confirms it (docs/setup/deploy.md, "Confirm the pager subscription").
resource "aws_sns_topic_subscription" "shared_pager" {
  topic_arn              = aws_sns_topic.shared_pages.arn
  protocol               = "https"
  endpoint               = var.pager_endpoint
  endpoint_auto_confirms = false
}

resource "aws_cloudwatch_metric_alarm" "break_glass_assumed" {
  alarm_name          = "zuz-prod-assume-break-glass"
  alarm_description   = "zuz-break-glass in prod was assumed (any region or the global endpoint; organization trail). Runbook: docs/setup/prod-access.md."
  namespace           = "ZuzAudit"
  metric_name         = aws_cloudwatch_log_metric_filter.break_glass_assumed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.shared_pages.arn]
}

resource "aws_cloudwatch_metric_alarm" "access_role_assumed" {
  alarm_name          = "zuz-prod-assume-access-role"
  alarm_description   = "OrganizationAccountAccessRole in prod was assumed (any region or the global endpoint; organization trail). Runbook: docs/setup/prod-access.md."
  namespace           = "ZuzAudit"
  metric_name         = aws_cloudwatch_log_metric_filter.access_role_assumed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.shared_pages.arn]
}

# ---- Security Hub ------------------------------------------------------------------------------

resource "aws_securityhub_account" "this" {
  enable_default_standards  = false
  control_finding_generator = "SECURITY_CONTROL"
}

resource "aws_securityhub_organization_admin_account" "this" {
  admin_account_id = var.shared_account_id
  depends_on       = [aws_securityhub_account.this, aws_organizations_organization.this]
}

resource "aws_securityhub_organization_configuration" "this" {
  auto_enable = true
  depends_on  = [aws_securityhub_organization_admin_account.this]
}

resource "aws_securityhub_standards_subscription" "fsbp" {
  standards_arn = "arn:${data.aws_partition.current.partition}:securityhub:${var.region}::standards/aws-foundational-security-best-practices/v/1.0.0"
  depends_on    = [aws_securityhub_account.this]
}

# ---- Locked backup vault (DR destination) ------------------------------------------------------

# T-1317: AWS Backup copies between accounts only when cross-account backup is on in the management account (this one); prod's
# copy_action to the locked vault does nothing without it. The setting is organization-wide (UpdateGlobalSettings, once).
#
# T-1400: GetGlobalSettings always returns all three keys, so listing only the first made every plan show an in-place update that removes
# the other two (seen in the owner's applies of 2026-12-09/10). The two are set to what AWS returns today, "false", so the plan is clean and
# behaviour is unchanged: no delegated administrator and no multi-party approval (isMpaEnabled; this config sets up neither).
resource "aws_backup_global_settings" "this" {
  global_settings = {
    isCrossAccountBackupEnabled     = "true"
    isDelegatedAdministratorEnabled = "false"
    isMpaEnabled                    = "false"
  }

  # Cross-account backup needs the organization and its trusted access for backup.amazonaws.com first (nothing else orders them).
  depends_on = [aws_organizations_organization.this]
}

# T-1317: zuz-locked, its lock, policy and key are in var.locked_vault_region (aws.vault); prod's copy from eu-west-1 is one cross-Region,
# cross-account action (RDS supports both in a single copy action). envs/shared was never applied, so nothing is moved in state: no
# `moved` block is needed.
resource "aws_backup_vault" "locked" {
  provider    = aws.vault
  name        = "zuz-locked"
  kms_key_arn = module.kms_backup.key_arn

  lifecycle {
    precondition {
      condition     = contains(var.allowed_regions, var.locked_vault_region)
      error_message = "locked_vault_region must be one of allowed_regions."
    }
  }
}

resource "aws_backup_vault_lock_configuration" "locked" {
  provider            = aws.vault
  backup_vault_name   = aws_backup_vault.locked.name
  changeable_for_days = 3
  min_retention_days  = 35
  max_retention_days  = 400
}

data "aws_iam_policy_document" "vault" {
  statement {
    sid       = "MemberAccountsCopyIn"
    actions   = ["backup:CopyIntoBackupVault"]
    resources = [aws_backup_vault.locked.arn]
    principals {
      type        = "AWS"
      identifiers = [for id in local.member_ids : "arn:${data.aws_partition.current.partition}:iam::${id}:root"]
    }
  }
}

resource "aws_backup_vault_policy" "locked" {
  provider          = aws.vault
  backup_vault_name = aws_backup_vault.locked.name
  policy            = data.aws_iam_policy_document.vault.json
}
