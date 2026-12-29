# T-0039 (part 4b of T-0076, decision (c)): staging's zuz-deploy cannot widen its own reach. Every pull-request preview job reaches
# zuz-deploy through zuz-github-ci, so zuz-deploy must not be able to edit its own policies (and drop T-0089's guard), edit the
# boundary or zuz-deploy-record, or create a zuz-* role broader than itself that trusts it. The controls:
# - the permissions boundary zuz-deploy-boundary on every role the staging root creates, other than zuz-deploy and zuz-deploy-record;
# - in zuz-deploy's zuz-iam-scope, an iam:PermissionsBoundary condition (no zuz-* role may be created or have its policies changed
#   unless it carries the boundary) and explicit resource denies on zuz-deploy itself and on the boundary policy.
# Gating: T-0089's guard and the SCP statement exist only when staging_deploy_cutover is true (the default since T-0090; before it
# deploy.yml wrote the record as zuz-deploy). This card's denies are NOT gated: they refuse no record write and no IAM call that deploy.yml's applies make
# once the guarded set has been applied by an operator (T-0076 decision (e)); the *_before_the_cutover run proves the parts of that a
# plan can show. Providers are mocked, so nothing reaches AWS; the asserts read the policy documents' `statement` blocks.
# Not covered here: that AWS accepts iam:CreateRole with a boundary under these statements (T-0090's post-apply check verifies it).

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
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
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

# The services' count on the database's security group needs a known id. Overriding the whole rds module (as markets.tftest.hcl does)
# would hide its monitoring role, so the group is applied first with the certificate, as in iam-boundary-plumbing.tftest.hcl.
override_resource {
  target = module.rds.aws_security_group.this
  values = { id = "sg-0000000000000000d" }
}

# A real apply knows the boundary's ARN; the mock is given the one AWS would return, so the plan below can compare it.
override_resource {
  target = aws_iam_policy.deploy_boundary
  values = { arn = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary" }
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

run "staging_certificate_database_group_and_boundary" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary]
  }
}

# ---- the boundary ---------------------------------------------------------------------------------------------------------

run "the_boundary_is_a_ceiling_with_denies" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary.name == "zuz-deploy-boundary" && aws_iam_policy.deploy_boundary.policy == data.aws_iam_policy_document.deploy_boundary.json
    error_message = "the boundary is the managed policy zuz-deploy-boundary, carrying the document asserted below"
  }

  assert {
    condition     = output.deploy_boundary_arn == "arn:aws:iam::444444444444:policy/zuz-deploy-boundary" && output.deploy_boundary_arn == aws_iam_policy.deploy_boundary.arn
    error_message = "deploy_boundary_arn is the boundary's ARN, the one infra/preview composes"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "the boundary has exactly one Allow, of * on * without a condition: a ceiling that grants nothing by itself"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : contains(["Allow", "Deny"], s.effect) && length(s.condition) == 0
    ]) && toset([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.sid]) == toset(["Ceiling", "DenyRecordWrites", "DenyIamWrites", "DenyDeployRoles", "SecretWrites"])
    error_message = "the boundary holds Ceiling, DenyRecordWrites, DenyIamWrites, DenyDeployRoles and SecretWrites, all unconditional"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyRecordWrites"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyRecordWrites"
      ])) == toset([
      "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
      "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyRecordWrites"
      ])) == toset([
      "arn:aws:ssm:*:444444444444:parameter/zuz/staging/deployed-*",
      "arn:aws:ssm:*:444444444444:parameter/zuz/staging/deploy-in-progress*",
    ])
    error_message = "the boundary denies every record write, with the same actions and parameter ARNs as T-0089's DenyRecordWrites"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyRecordWrites"
      ])) == toset(one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.actions if s.sid == "DenyRecordWrites"
      ])) && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyRecordWrites"
      ])) == toset(one([
      for s in data.aws_iam_policy_document.deploy_guard.statement : s.resources if s.sid == "DenyRecordWrites"
    ]))
    error_message = "the boundary's record deny and the guard's cannot drift apart"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyIamWrites"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"
      ])) == toset([
      "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
      "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyIamWrites"
    ])) == toset(["*"])
    error_message = "a bounded role may make no IAM write anywhere, so it cannot widen itself or another role"
  }

  assert {
    condition = alltrue([
      for a in ["iam:PassRole", "iam:GetRole", "iam:ListRoles", "iam:GetPolicy", "iam:SimulatePrincipalPolicy"] : alltrue([
        for p in one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"]) :
        !can(regex("^${replace(p, "*", ".*")}$", a))
      ])
    ])
    error_message = "the IAM write deny leaves iam:PassRole and IAM reads alone"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyDeployRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyDeployRoles"
        ])) == toset(["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"
    ])) == toset(["arn:aws:iam::444444444444:role/zuz-deploy", "arn:aws:iam::444444444444:role/zuz-deploy-record"])
    error_message = "a bounded role may neither pass nor assume zuz-deploy or zuz-deploy-record"
  }

  # T-2186: a secret is written under the events prefix only.
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "SecretWrites"
      ]).effect == "Deny" && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "SecretWrites"])) == toset([
      "secretsmanager:Create*", "secretsmanager:Delete*", "secretsmanager:Put*", "secretsmanager:Update*", "secretsmanager:Restore*", "secretsmanager:Rotate*",
      "secretsmanager:Cancel*", "secretsmanager:Replicate*", "secretsmanager:Remove*", "secretsmanager:Stop*", "secretsmanager:Tag*", "secretsmanager:Untag*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_resources if s.sid == "SecretWrites"
    ])) == toset(["arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/webhooks/*"])
    error_message = "SecretWrites denies every write of a secret outside zuz/staging/webhooks/"
  }
}

# ---- every role the root creates carries it --------------------------------------------------------------------------------

run "every_staging_role_but_the_guarded_two_is_bounded" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == aws_iam_policy.deploy_boundary.arn]
    ]))
    error_message = "every module role (ecs-service execution and task, migrate execution, flow logs, RDS monitoring) carries the boundary"
  }

  assert {
    condition = length(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : keys(m.iam_role_permissions_boundaries)
    ])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "the assertion covers every module role: flow, monitoring, migrate execution, and two per service (two markets)"
  }

  assert {
    condition = alltrue([
      for r in [aws_iam_role.backup, aws_iam_role.plan, aws_iam_role.db_tool_execution] :
      r.permissions_boundary == aws_iam_policy.deploy_boundary.arn
    ]) && aws_iam_role.plan.name == "zuz-plan"
    error_message = "the backup role, zuz-plan and the db-tool execution role carry the boundary"
  }

  assert {
    condition     = aws_iam_role.deploy.permissions_boundary == null && aws_iam_role.deploy_record.permissions_boundary == null
    error_message = "zuz-deploy and zuz-deploy-record carry no boundary: the explicit denies guard them, and an operator changes them"
  }
}

# ---- zuz-deploy's policies (after the cut-over: the guard is present) ---------------------------------------------------------

run "zuz_deploy_cannot_widen_its_reach" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    staging_deploy_cutover = true
  }

  assert {
    condition     = aws_iam_role_policy.deploy_iam.name == "zuz-iam-scope" && aws_iam_role_policy.deploy_iam.policy == data.aws_iam_policy_document.deploy_iam.json && length(aws_iam_role_policy.deploy_guard) == 1 && aws_iam_role_policy.deploy_guard[0].name == "zuz-deploy-guard"
    error_message = "zuz-deploy carries zuz-iam-scope and, after the cut-over, zuz-deploy-guard (addresses kept: T-0090's guarded-set check names them)"
  }

  assert {
    condition = alltrue([
      for a in [
        "iam:CreateRole", "iam:DeleteRole", "iam:GetRole", "iam:UpdateRole", "iam:UpdateAssumeRolePolicy", "iam:TagRole", "iam:UntagRole",
        "iam:ListRolePolicies", "iam:ListAttachedRolePolicies", "iam:ListInstanceProfilesForRole", "iam:PutRolePolicy",
        "iam:DeleteRolePolicy", "iam:GetRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PassRole",
        "iam:PutRolePermissionsBoundary",
      ] : contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "ManageZuzRoles"]), a)
    ]) && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == "ManageZuzRoles"]) == "Allow"
    error_message = "ManageZuzRoles keeps its grants and adds iam:PutRolePermissionsBoundary"
  }

  assert {
    condition     = !contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "ManageZuzRoles"]), "iam:DeleteRolePermissionsBoundary")
    error_message = "ManageZuzRoles does not grant removing a boundary"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "ReadBoundary"
      ]).effect == "Allow" && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "ReadBoundary"
        ])) == toset(["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListPolicyTags"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "ReadBoundary"
    ])) == toset(["arn:aws:iam::444444444444:policy/zuz-deploy-boundary"])
    error_message = "ReadBoundary lets the refresh read the boundary policy, and only it"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyUnboundedRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyUnboundedRoles"
      ])) == toset([
      "iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
      "iam:PutRolePermissionsBoundary",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyUnboundedRoles"
    ])) == toset(["arn:aws:iam::444444444444:role/zuz-*"])
    error_message = "DenyUnboundedRoles covers creating a zuz-* role, changing its policies and setting its boundary"
  }

  assert {
    condition = length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyUnboundedRoles"])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyUnboundedRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.deploy_boundary.arn])
    ])
    error_message = "DenyUnboundedRoles applies unless iam:PermissionsBoundary is exactly the boundary (a role without one lacks the key, so it applies)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyBoundaryRemoval"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["iam:DeleteRolePermissionsBoundary"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["arn:aws:iam::444444444444:role/zuz-*"]) && length(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyBoundaryRemoval"
    ])) == 0
    error_message = "DenyBoundaryRemoval: no zuz-* role may lose its boundary"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenySelf"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.not_actions if s.sid == "DenySelf"
      ])) == toset(["iam:Get*", "iam:List*"]) && one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenySelf"
      ]) == null && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenySelf"
        ])) == toset(["arn:aws:iam::444444444444:role/zuz-deploy"]) && length(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenySelf"
    ])) == 0
    error_message = "DenySelf denies everything but iam:Get*/List* on zuz-deploy (its trust, its policies, tags, delete, PassRole)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_iam.statement : s if s.sid == "DenyBoundaryPolicy"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyBoundaryPolicy"
      ])) == toset([
      "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy",
      "iam:UntagPolicy",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyBoundaryPolicy"
    ])) == toset(["arn:aws:iam::444444444444:policy/zuz-deploy-boundary"])
    error_message = "DenyBoundaryPolicy: zuz-deploy may not change or delete the boundary policy"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_iam.statement : s.sid]) == toset([
      "ManageZuzRoles", "ManageSamlProvider", "ServiceLinkedRoles", "ReadBoundary", "DenyUnboundedRoles", "DenyBoundaryRemoval",
      "DenySelf", "DenyBoundaryPolicy",
    ])
    error_message = "zuz-iam-scope holds exactly the three T-0070 grants, ReadBoundary and the four T-0039 denies"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.deploy_guard.statement : s.sid]) == toset(["DenyRecordWrites", "DenyRecordRole"])
    error_message = "T-0089's DenyRecordWrites and DenyRecordRole are unchanged in zuz-deploy-guard"
  }
}

# ---- before the cut-over (the default): nothing new refuses what deploy.yml does today ---------------------------------------
# deploy.yml (before T-0090) writes the record as zuz-deploy and applies the whole root as zuz-deploy. This card's denies are ungated,
# so this run shows they cannot refuse that: none touches SSM or the record; the two that deny actions zuz-deploy is granted today
# (DenyUnboundedRoles, DenySelf) bind only roles outside what a CI apply changes, because every role in the root carries the boundary
# except zuz-deploy and zuz-deploy-record, the guarded set an operator applies (T-0076 decision (e)); the other two deny only actions
# zuz-deploy has no grant for. ReadBoundary (the refresh needs it) is ungated too.
run "nothing_new_refuses_deploy_yml_before_the_cutover" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # The default before T-0090; since T-0090 the roll-out's back-out.
  variables {
    staging_deploy_cutover = false
  }

  assert {
    condition     = var.staging_deploy_cutover == false && length(aws_iam_role_policy.deploy_guard) == 0
    error_message = "with the cut-over off zuz-deploy carries no zuz-deploy-guard"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_iam.statement : s.sid]) == toset([
      "ManageZuzRoles", "ManageSamlProvider", "ServiceLinkedRoles", "ReadBoundary", "DenyUnboundedRoles", "DenyBoundaryRemoval",
      "DenySelf", "DenyBoundaryPolicy",
    ]) && aws_iam_role_policy.deploy_iam.name == "zuz-iam-scope"
    error_message = "zuz-iam-scope, with ReadBoundary and the four denies, is not gated on the cut-over"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.deploy_iam.statement : [
        [for a in(s.actions == null ? [] : tolist(s.actions)) : startswith(a, "iam:")],
        [for r in s.resources : can(regex("^arn:aws:iam::444444444444:(role|policy)/zuz-", r))],
        [s.not_resources == null],
      ] if s.effect == "Deny"
    ]))
    error_message = "every deny in zuz-iam-scope names only IAM actions (or NotAction) on zuz-* IAM roles and policies: no SSM, no record parameter"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_iam.statement :
      toset(s.resources) == toset(["arn:aws:iam::444444444444:role/zuz-deploy"]) if s.effect == "Deny" && s.not_actions != null
    ])
    error_message = "the only NotAction deny (DenySelf) is on zuz-deploy alone, whose role deploy.yml never changes, passes or assumes as itself"
  }

  # The actions denied by DenyBoundaryRemoval and DenyBoundaryPolicy appear in no Allow of zuz-iam-scope, and PowerUserAccess grants no
  # IAM write: so they refuse nothing zuz-deploy can do today.
  assert {
    condition = alltrue(flatten([
      for d in [
        for s in data.aws_iam_policy_document.deploy_iam.statement : s if contains(["DenyBoundaryRemoval", "DenyBoundaryPolicy"], s.sid)
        ] : [
        for a in d.actions : alltrue([
          for g in data.aws_iam_policy_document.deploy_iam.statement : !contains(g.actions, a) if g.effect == "Allow"
        ])
      ]
    ]))
    error_message = "DenyBoundaryRemoval and DenyBoundaryPolicy deny only actions zuz-deploy has no grant for"
  }

  # DenyUnboundedRoles binds a zuz-* role without the boundary. In this root those are exactly the guarded two.
  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == aws_iam_policy.deploy_boundary.arn]
      ])) && alltrue([
      for r in [aws_iam_role.backup, aws_iam_role.plan, aws_iam_role.db_tool_execution] : r.permissions_boundary == aws_iam_policy.deploy_boundary.arn
    ])
    error_message = "before the cut-over too, every role a CI apply may change carries the boundary, so DenyUnboundedRoles refuses none of its calls"
  }

  assert {
    condition     = one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == "ReadBoundary"]) == "Allow"
    error_message = "the refresh of the boundary policy works as zuz-deploy before the cut-over"
  }
}

# ---- the in-house events adapter (T-2186) ------------------------------------------------------------------------------------------

run "events_are_simulated_by_default" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition = var.provider_events == "sim" && alltrue([
      for m in concat(values(module.api), values(module.worker), values(module.jit)) :
      length(setintersection(keys(m.environment), ["PROVIDER_EVENTS", "EVENTS_SECRET_PREFIX", "EVENTS_SECRET_KMS_KEY_ID"])) == 0
    ])
    error_message = "sim is the default and gives no task a key"
  }

  assert {
    condition     = local.task_policy_json == one(module.ses[*].task_policy_json) && length(module.secrets.events_statements) == 0
    error_message = "with sim the task roles' policy is the send policy, or none"
  }
}

run "in_house_events_reach_the_api_and_the_worker" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_events = "in-house"
  }

  override_module {
    target  = module.kms_secrets
    outputs = { key_arn = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000002", key_id = "00000000-0000-0000-0000-000000000002" }
  }

  assert {
    condition = alltrue([
      for m in concat(values(module.api), values(module.worker)) :
      m.environment["PROVIDER_EVENTS"] == "in-house" && m.environment["EVENTS_SECRET_PREFIX"] == "zuz/staging/webhooks" && m.environment["EVENTS_SECRET_KMS_KEY_ID"] == "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000002" && m.environment["AWS_REGION"] == "il-central-1"
    ])
    error_message = "every api and worker gets the adapter, its prefix, the key the grant names and the region"
  }

  # The policy both roles are given (infra-contract.test.ts holds each module to it, and jit to none).
  assert {
    condition = jsonencode(jsondecode(local.task_policy_json).Statement) == jsonencode([
      {
        Sid    = "EventsSecrets"
        Effect = "Allow"
        Action = [
          "secretsmanager:CreateSecret", "secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret",
          "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecretVersionStage", "secretsmanager:DeleteSecret",
        ]
        Resource = ["arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/webhooks/*"]
      },
      {
        Sid       = "EventsSecretsKey"
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = ["arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000002"]
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.il-central-1.amazonaws.com" } }
      },
    ])
    error_message = "the task policy is the six calls under the prefix and the use of the key through Secrets Manager, and nothing else"
  }

  assert {
    condition = alltrue([
      for m in values(module.jit) :
      length(setintersection(keys(m.environment), ["PROVIDER_EVENTS", "EVENTS_SECRET_PREFIX", "EVENTS_SECRET_KMS_KEY_ID"])) == 0
    ])
    error_message = "the card decision service gets no events key"
  }
}

run "in_house_events_keep_the_send_policy" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_events = "in-house"
    ses_enabled     = true
    ses_region      = "il-central-1"
  }

  override_module {
    target  = module.kms_secrets
    outputs = { key_arn = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000002", key_id = "00000000-0000-0000-0000-000000000002" }
  }

  assert {
    condition = jsonencode(jsondecode(local.task_policy_json).Statement) == jsonencode(concat(
      jsondecode(one(module.ses[*].task_policy_json)).Statement, module.secrets.events_statements
    ))
    error_message = "the send statements stay beside the events statements"
  }
}

# Every id a first apply does not know stays unknown here (T-1543): the policy's existence is known all the same.
run "in_house_events_plan_with_the_key_unknown" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_events = "in-house"
  }
}

run "another_events_provider_is_refused" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    provider_events = "svix"
  }

  expect_failures = [var.provider_events]
}
