# T-1317: cross-account backup is on for the organization, zuz-locked (with its lock, policy and key) is in locked_vault_region on the
# aws.vault provider, and the vault policy and the key policy name exactly the member accounts. Nothing reaches AWS.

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

run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

run "cross_account_backup_and_locked_vault" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = aws_backup_global_settings.this.global_settings == tomap({ isCrossAccountBackupEnabled = "true", isDelegatedAdministratorEnabled = "false", isMpaEnabled = "false" })
    error_message = "cross-account backup is turned on in the management account, and the two settings AWS always returns are set to their live values (false) so the plan has no standing diff (T-1400)"
  }

  assert {
    condition     = var.locked_vault_region == "eu-central-1" && contains(var.allowed_regions, var.locked_vault_region)
    error_message = "locked_vault_region defaults to eu-central-1, inside allowed_regions"
  }

  assert {
    condition     = aws_backup_vault_lock_configuration.locked.min_retention_days == 35 && aws_backup_vault_lock_configuration.locked.max_retention_days == 400 && aws_backup_vault_lock_configuration.locked.changeable_for_days == 3
    error_message = "the vault lock stays 35 / 400 days with a 3-day cooling-off"
  }

  # Exactly the member accounts' roots, never "*" (the policy document is mocked, so its statements are read, not its JSON).
  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.vault.statement : [for p in st.principals : p.identifiers]
    ])) == toset(["arn:aws:iam::444444444444:root", "arn:aws:iam::555555555555:root"]) && toset(local.member_ids) == toset(["444444444444", "555555555555"]) && toset(module.kms_backup.cross_account_ids) == toset(["444444444444", "555555555555"])
    error_message = "the zuz-locked vault policy and module.kms_backup's cross_account_ids are staging's and prod's account ids alone"
  }

  assert {
    condition     = alltrue([for st in data.aws_iam_policy_document.vault.statement : toset(st.actions) == toset(["backup:CopyIntoBackupVault"])])
    error_message = "members may only copy into the vault"
  }
}

# The vault's ARN is known only after an apply: the vault alone is applied against the mocks, and the output names eu-central-1.
run "locked_backup_vault_arn_names_the_vault_region" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_backup_vault.locked]
  }

  assert {
    condition     = output.locked_backup_vault_arn == "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
    error_message = "locked_backup_vault_arn names eu-central-1"
  }
}

# Account ids are known only after the accounts are applied, as a real organization's are.
run "shared_organization_with_extra_member" {
  command = apply

  module {
    source = "./envs/shared"
  }

  variables {
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
      extra   = { name = "club-extra", email = "aws+club-extra@zuz.test" }
    }
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

# Broken version: a further member account yields exactly the member set, never "*".
run "extra_member_is_listed_not_wildcarded" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
      extra   = { name = "club-extra", email = "aws+club-extra@zuz.test" }
    }
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.vault.statement : [for p in st.principals : p.identifiers]
    ])) == toset([for id in local.member_ids : "arn:aws:iam::${id}:root"]) && length(local.member_ids) == 3 && !contains(local.member_ids, "*")
    error_message = "the vault policy names exactly the member set"
  }
}

# Broken version: a vault region outside allowed_regions fails the plan.
run "locked_vault_region_outside_allowed_regions" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    locked_vault_region = "ap-southeast-1"
  }

  expect_failures = [aws_backup_vault.locked]
}

# T-1343: module.kms_backup's narrowing toggle, off by default (T-1331's broad statement). On, the kms:ViaService values are backup and rds
# in var.locked_vault_region, which is both the key's region and the copy destination's.
run "kms_backup_is_not_narrowed_by_default" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = var.kms_backup_cross_account_narrow == false && length(module.kms_backup.cross_account_via_services) == 0
    error_message = "kms_backup_cross_account_narrow defaults to false and then module.kms_backup.cross_account_via_services is empty"
  }
}

run "kms_backup_narrowed_names_backup_and_rds_in_the_vault_region" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    kms_backup_cross_account_narrow = true
  }

  assert {
    condition     = toset(module.kms_backup.cross_account_via_services) == toset(["backup.eu-central-1.amazonaws.com", "rds.eu-central-1.amazonaws.com"]) && length(module.kms_backup.cross_account_via_services) == 2
    error_message = "narrowed: exactly backup and rds in locked_vault_region (eu-central-1)"
  }

  assert {
    condition     = toset(module.kms_backup.cross_account_ids) == toset(["444444444444", "555555555555"])
    error_message = "narrowing changes the conditions, not the accounts the key names"
  }
}
