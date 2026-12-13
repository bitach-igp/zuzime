# T-0089 (part 2 of T-0076): staging's deploy record (/zuz/staging/deployed-image-tag, deployed-at, deploy-in-progress), which the
# prod soak gate reads, is writable only by staging's zuz-deploy-record, which only club-shared's zuz-github-staging-deploy (deploy.yml
# on environment:staging from main) may assume. zuz-deploy, which every pull-request preview job reaches through zuz-github-ci, gets an
# explicit deny on the record and on the record role. The organization SCP zuz-guardrails denies the same writes to every principal
# in a member account other than staging's zuz-deploy-record. Providers are mocked, so nothing reaches AWS; the asserts read the
# policy documents' `statement` blocks, which a mocked plan knows (the rendered `json` is a mock).
# The guard and the SCP statement exist only when staging_deploy_cutover is true in both roots (default true since T-0090, which moved
# deploy.yml's record writes to zuz-deploy-record; false is the roll-out's back-out). Both values are tested.
# Not covered here: T-0039's self-edit and boundary denies (staging-iam-boundary.tftest.hcl), and the SCP binds nothing
# until the organization is applied.

mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  # arn: envs/shared's module.ecr (T-0086) reads the caller's issuing role through aws_iam_session_context, which validates it.
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444", arn = "arn:aws:sts::444444444444:assumed-role/admin/test" }
  }

  # envs/shared (the SCP runs at the end). ARNs are validated at plan time, so they must look real.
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

# envs/staging declares these aliases; unused by the asserts, but an unmocked alias would look for real credentials.
mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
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
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

# The whole-root plan of envs/staging needs the database's security group and the alarms module's outputs, which a mocked plan cannot
# know (as in oidc.tftest.hcl and markets.tftest.hcl).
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

# Staging gets a fixed id and prod's is prod_account_id (T-1305), distinct, so the SCP's exemption can be shown to name staging's and not prod's.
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
  target = aws_organizations_account.member["staging"]
  values = { id = "444444444444" }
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

# A mocked plan cannot know the ACM validation records, so the certificate is applied alone first (against the mocks), as the other
# whole-root runs of envs/staging do.
run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_deploy_record_is_written_only_by_zuz_deploy_record" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # After T-0090's cut-over (the default is false until then; see the *_before_the_cutover runs).
  variables {
    staging_deploy_cutover = true
  }

  # ---- zuz-deploy-record: the role, its trust ----

  assert {
    condition     = aws_iam_role.deploy_record.name == "zuz-deploy-record" && aws_iam_role.deploy_record.max_session_duration == 3600
    error_message = "the record role is zuz-deploy-record, with one-hour sessions"
  }

  assert {
    condition     = aws_iam_role.deploy_record.assume_role_policy == data.aws_iam_policy_document.deploy_record_trust.json
    error_message = "zuz-deploy-record carries the trust document asserted below"
  }

  assert {
    condition = length(data.aws_iam_policy_document.deploy_record_trust.statement) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_record_trust.statement :
      s.effect == "Allow" && toset(s.actions) == toset(["sts:AssumeRole"]) && s.not_actions == null && length(s.not_principals) == 0 &&
      length(s.principals) == 1 && length(s.condition) == 0
    ])
    error_message = "the trust is one Allow of sts:AssumeRole alone (no TagSession, no other action), with one principal block"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_record_trust.statement : alltrue([
        for p in s.principals : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:role/zuz-github-staging-deploy"])
      ])
    ])
    error_message = "zuz-deploy-record trusts exactly club-shared's zuz-github-staging-deploy (T-0076): no Federated or Service principal"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.deploy_record_trust.statement : [
        for p in s.principals : [
          for id in p.identifiers :
          !can(regex("(zuz-github-ci|zuz-github-ci-prod|role/zuz-deploy)$|:root$|^\\*$|^[0-9]{12}$", id))
        ]
      ]
    ]))
    error_message = "the record role's trust names neither zuz-github-ci, zuz-github-ci-prod, zuz-deploy, an account root nor *"
  }

  # ---- zuz-deploy-record: its one inline policy ----

  assert {
    condition     = aws_iam_role_policy.deploy_record.role == "zuz-deploy-record" && aws_iam_role_policy.deploy_record.policy == data.aws_iam_policy_document.deploy_record.json
    error_message = "the record role's inline policy is attached to zuz-deploy-record and carries the document asserted below"
  }

  assert {
    condition = length(data.aws_iam_policy_document.deploy_record.statement) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_record.statement :
      s.effect == "Allow" && toset(s.actions) == toset(["ssm:PutParameter", "ssm:DeleteParameter"]) && s.not_actions == null &&
      s.not_resources == null && length(s.condition) == 0 && toset(s.resources) == toset([
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-image-tag",
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-at",
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deploy-in-progress",
      ])
    ])
    error_message = "zuz-deploy-record may put and delete exactly the three record parameters, and nothing else"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.deploy_record.statement : [
        [for r in s.resources : !strcontains(r, "*")],
        [for a in s.actions : !startswith(a, "kms:") && !strcontains(a, "*")],
      ]
    ]))
    error_message = "the record role's policy has no wildcard resource or action and no kms: action (the record stays String)"
  }

  # ---- zuz-deploy-guard on zuz-deploy ----

  assert {
    condition     = length(aws_iam_role_policy.deploy_guard) == 1 && aws_iam_role_policy.deploy_guard[0].name == "zuz-deploy-guard" && aws_iam_role_policy.deploy_guard[0].role == "zuz-deploy" && aws_iam_role_policy.deploy_guard[0].policy == data.aws_iam_policy_document.deploy_guard.json
    error_message = "zuz-deploy carries the inline policy zuz-deploy-guard"
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.deploy_guard.statement : s.effect == "Deny" && length(s.condition) == 0])
    error_message = "every statement of zuz-deploy-guard is an unconditional Deny"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.actions if s.sid == "DenyRecordWrites"
      ])) == toset([
      "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
      "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
    ])
    error_message = "DenyRecordWrites denies every SSM write on the record (put, delete, labels, tags, resource policies)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.resources if s.sid == "DenyRecordWrites"
      ])) == toset([
      "arn:aws:ssm:*:444444444444:parameter/zuz/staging/deployed-*",
      "arn:aws:ssm:*:444444444444:parameter/zuz/staging/deploy-in-progress*",
    ])
    error_message = "DenyRecordWrites covers deployed-* and deploy-in-progress* under /zuz/staging/ in staging's account, in any region"
  }

  assert {
    condition = alltrue([
      for p in [
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-image-tag",
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-at",
        "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deploy-in-progress",
        ] : anytrue([
          for r in one([for s in data.aws_iam_policy_document.deploy_guard.statement : s.resources if s.sid == "DenyRecordWrites"]) :
          can(regex("^${replace(replace(r, ".", "\\."), "*", ".*")}$", p))
      ])
    ])
    error_message = "each record parameter the record role writes is matched by the deny on zuz-deploy"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.not_actions if s.sid == "DenyRecordRole"
      ])) == toset(["iam:Get*", "iam:List*"]) && one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.actions if s.sid == "DenyRecordRole"
      ]) == null && toset(one([
        for s in data.aws_iam_policy_document.deploy_guard.statement : s.resources if s.sid == "DenyRecordRole"
    ])) == toset(["arn:aws:iam::444444444444:role/zuz-deploy-record"])
    error_message = "DenyRecordRole denies everything but iam:Get*/List* on zuz-deploy-record (trust, policies, delete, tags, PassRole, AssumeRole)"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.deploy_guard.statement : s.sid]) == toset(["DenyRecordWrites", "DenyRecordRole"])
    error_message = "zuz-deploy-guard holds DenyRecordWrites and DenyRecordRole (T-0039's denies are in zuz-iam-scope)"
  }

  # ---- nothing else in the root opens the record ----

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.not_resources if s.sid == "DenyParameterValues"
      ])) == toset([
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-image-tag",
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/preview/*",
    ])
    error_message = "zuz-plan's readable parameters are unchanged: deployed-image-tag and preview/*"
  }

  # Every policy document declared in this root other than the record role's and the guard (db_tool_execution's resources are the RDS
  # master secret and two KMS keys, unknown to a mocked plan, so it is left out). Documents inside modules are rendered by the mock and
  # cannot be read here; none of them names /zuz/staging/deploy* or zuz-deploy-record (grep).
  assert {
    condition = alltrue(flatten([
      for d in [
        data.aws_iam_policy_document.deploy_trust, data.aws_iam_policy_document.deploy_iam, data.aws_iam_policy_document.plan_trust,
        data.aws_iam_policy_document.plan_deny, data.aws_iam_policy_document.backup_trust, data.aws_iam_policy_document.ecs_tasks_trust,
        ] : [
        for s in d.statement : [
          for r in concat(s.resources == null ? [] : tolist(s.resources), s.not_resources == null ? [] : tolist(s.not_resources)) :
          !can(regex("zuz-deploy-record|/zuz/staging/deploy", r))
        ] if s.effect != "Deny"
      ]
    ]))
    error_message = "no Allow of another role in this root names a record parameter or zuz-deploy-record"
  }

  assert {
    condition = alltrue([
      for k, p in aws_ssm_parameter.preview : !contains([
        "/zuz/staging/deployed-image-tag", "/zuz/staging/deployed-at", "/zuz/staging/deploy-in-progress",
      ], p.name) && p.type == "String"
    ])
    error_message = "the root declares no aws_ssm_parameter for the record: deploy.yml writes it, as String (T-0090)"
  }

  # ---- output ----

  assert {
    condition     = output.deploy_record_role_arn == "arn:aws:iam::444444444444:role/zuz-deploy-record"
    error_message = "deploy_record_role_arn equals the ARN envs/shared composes for module.oidc (T-0076)"
  }
}

# With the cut-over off (the default before T-0090; since T-0090 only the roll-out's back-out, -var staging_deploy_cutover=false), nothing
# may refuse zuz-deploy's record writes. The record role and its Allow exist (they refuse nothing); the guard does not.
run "staging_nothing_refuses_zuz_deploy_before_the_cutover" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    staging_deploy_cutover = false
  }

  assert {
    condition     = var.staging_deploy_cutover == false && length(aws_iam_role_policy.deploy_guard) == 0
    error_message = "with the cut-over off zuz-deploy carries no zuz-deploy-guard"
  }

  # T-0039's denies in zuz-iam-scope are not gated: they name only IAM actions on zuz-* IAM roles and policies, so none refuses a record
  # write (tests/staging-iam-boundary.tftest.hcl shows they refuse nothing else deploy.yml does either).
  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.deploy_iam.statement : [
        [for a in(s.actions == null ? [] : tolist(s.actions)) : !startswith(a, "ssm:") && a != "*"],
        [for r in s.resources : !can(regex("parameter/|^\\*$", r))],
      ] if s.effect == "Deny"
    ])) && aws_iam_role_policy_attachment.deploy_power_user.role == "zuz-deploy"
    error_message = "zuz-deploy's other policies refuse no record write: PowerUserAccess still lets it write the record"
  }

  assert {
    condition     = aws_iam_role.deploy_record.name == "zuz-deploy-record" && aws_iam_role_policy.deploy_record.role == "zuz-deploy-record"
    error_message = "the record role and its Allow are not gated: they refuse nothing"
  }

  assert {
    condition     = output.deploy_record_role_arn == "arn:aws:iam::444444444444:role/zuz-deploy-record"
    error_message = "deploy_record_role_arn does not depend on the cut-over"
  }
}

# ---- envs/shared: the SCP statement ----------------------------------------------------------------------------------------
# The member accounts are applied alone first (against the mocks), so their ids are known to the plan, as a real organization's are
# after its first apply.

run "shared_member_accounts" {
  command = apply

  module {
    source = "./envs/shared"
  }

  variables {
    github_repository         = "acme/club"
    github_repository_subject = "acme@7/club@9"
    dmarc_report_address      = "dmarc@zuz.test"
    root_domain               = "zuz.test"
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id = "555555555555"
  }

  plan_options {
    target = [aws_organizations_account.member]
  }
}

run "the_scp_protects_staging_deploy_record" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    staging_deploy_cutover    = true
    region                    = "us-east-1" # club-shared's, which T-1306 requires in allowed_regions (the file's is staging's)
    github_repository         = "acme/club"
    github_repository_subject = "acme@7/club@9"
    dmarc_report_address      = "dmarc@zuz.test"
    root_domain               = "zuz.test"
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id = "555555555555"
  }

  assert {
    condition     = aws_organizations_policy.guardrails.name == "zuz-guardrails" && aws_organizations_policy.guardrails.content == data.aws_iam_policy_document.scp.json
    error_message = "the statement is in zuz-guardrails"
  }

  # T-1306: the policy binds staging through its own attachment (never the organization root).
  assert {
    condition     = aws_organizations_policy_attachment.guardrails_staging.target_id == aws_organizations_account.member["staging"].id
    error_message = "zuz-guardrails, and so ProtectStagingDeployRecord, is attached to the staging account"
  }

  assert {
    condition = length([
      for s in data.aws_iam_policy_document.scp.statement : s if s.sid == "ProtectStagingDeployRecord" && s.effect == "Deny"
    ]) == 1
    error_message = "the SCP has one Deny ProtectStagingDeployRecord"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.actions if s.sid == "ProtectStagingDeployRecord"
      ])) == toset([
      "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
      "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
    ])
    error_message = "the SCP denies the same SSM writes as zuz-deploy-guard's DenyRecordWrites"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.resources if s.sid == "ProtectStagingDeployRecord"
      ])) == toset([
      "arn:aws:ssm:*:*:parameter/zuz/staging/deployed-*",
      "arn:aws:ssm:*:*:parameter/zuz/staging/deploy-in-progress*",
    ])
    error_message = "the SCP covers deployed-* and deploy-in-progress* under /zuz/staging/ in every region and member account"
  }

  assert {
    condition = length(one([
      for s in data.aws_iam_policy_document.scp.statement : s.condition if s.sid == "ProtectStagingDeployRecord"
      ])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.scp.statement : s.condition if s.sid == "ProtectStagingDeployRecord"]) :
      c.test == "ArnNotEquals" && c.variable == "aws:PrincipalArn" && toset(c.values) == toset(["arn:aws:iam::444444444444:role/zuz-deploy-record"])
    ])
    error_message = "only staging's zuz-deploy-record is exempt (ArnNotEquals aws:PrincipalArn, the staging member account's id)"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.scp.statement : [
        for c in s.condition : [for v in c.values : !strcontains(v, "*") && !strcontains(v, "555555555555")]
      ] if s.sid == "ProtectStagingDeployRecord"
    ]))
    error_message = "the exemption has no wildcard and does not name the prod account: a zuz-deploy-record elsewhere is not exempt"
  }

  # The existing statements are unchanged (T-1306 adds its two operator-role guards and takes the public-access block out of
  # ProtectAuditTrailAndGuardrails; tests/shared-guardrails.tftest.hcl asserts them).
  assert {
    condition     = toset([for s in data.aws_iam_policy_document.scp.statement : s.sid]) == toset(["DenyLeavingOrganization", "ProtectAuditTrailAndGuardrails", "ProtectAccountPublicAccessBlock", "ProtectOrganizationAccessRole", "DenyRegionsOutsideAllowList", "ProtectStagingDeployRecord"])
    error_message = "the SCP's statements are the existing ones, T-1306's two and ProtectStagingDeployRecord"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.actions if s.sid == "DenyLeavingOrganization"
      ])) == toset(["organizations:LeaveOrganization"]) && toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.actions if s.sid == "ProtectAuditTrailAndGuardrails"
      ])) == toset([
      "cloudtrail:StopLogging", "cloudtrail:DeleteTrail", "cloudtrail:UpdateTrail",
      "securityhub:DisableSecurityHub", "backup:DeleteBackupVaultLockConfiguration",
    ])
    error_message = "DenyLeavingOrganization and ProtectAuditTrailAndGuardrails are unchanged"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.not_actions if s.sid == "DenyRegionsOutsideAllowList"
      ])) == toset([
      "a4b:*", "access-analyzer:*", "account:*", "acm:*", "aws-marketplace:*", "aws-portal:*",
      "budgets:*", "ce:*", "cloudfront:*", "cur:*", "globalaccelerator:*", "health:*", "iam:*",
      "kms:*", "organizations:*", "pricing:*", "route53:*", "route53domains:*", "s3:GetAccountPublicAccessBlock",
      "s3:ListAllMyBuckets", "shield:*", "sso:*", "sts:*", "support:*", "tag:*", "trustedadvisor:*",
      "waf:*", "wafv2:*",
      ]) && alltrue([
      for c in one([for s in data.aws_iam_policy_document.scp.statement : s.condition if s.sid == "DenyRegionsOutsideAllowList"]) :
      c.test == "StringNotEquals" && c.variable == "aws:RequestedRegion" && toset(c.values) == toset(["eu-west-1", "eu-central-1", "us-east-1"])
    ])
    error_message = "DenyRegionsOutsideAllowList is unchanged but for T-1306's regions"
  }
}

# With the cut-over off (the default before T-0090; since T-0090 the back-out): the SCP carries no ProtectStagingDeployRecord, so it
# refuses none of zuz-deploy's record writes; the existing statements are unchanged.
run "the_scp_refuses_no_record_write_before_the_cutover" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    github_repository         = "acme/club"
    github_repository_subject = "acme@7/club@9"
    dmarc_report_address      = "dmarc@zuz.test"
    root_domain               = "zuz.test"
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    }
    prod_account_id        = "555555555555"
    staging_deploy_cutover = false
    region                 = "us-east-1"
  }

  assert {
    condition     = var.staging_deploy_cutover == false && toset([for s in data.aws_iam_policy_document.scp.statement : s.sid]) == toset(["DenyLeavingOrganization", "ProtectAuditTrailAndGuardrails", "ProtectAccountPublicAccessBlock", "ProtectOrganizationAccessRole", "DenyRegionsOutsideAllowList"])
    error_message = "with the cut-over off the SCP is its other statements, without ProtectStagingDeployRecord"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.scp.statement : [
        for r in(s.resources == null ? [] : tolist(s.resources)) : !strcontains(r, "/zuz/staging/")
      ]
    ]))
    error_message = "no SCP statement names the staging deploy record before the cut-over"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.scp.statement : s.actions if s.sid == "ProtectAuditTrailAndGuardrails"
      ])) == toset([
      "cloudtrail:StopLogging", "cloudtrail:DeleteTrail", "cloudtrail:UpdateTrail",
      "securityhub:DisableSecurityHub", "backup:DeleteBackupVaultLockConfiguration",
    ])
    error_message = "ProtectAuditTrailAndGuardrails is unchanged"
  }
}
