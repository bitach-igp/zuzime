# T-1331: prod shares its RDS key (module.kms_rds, the key of the DB and of its AWS Backup recovery points) with club-shared, so the
# cross-account copy into zuz-locked works; no other key is shared. Providers are mocked as in env-regions.tftest.hcl: nothing reaches AWS.

mock_provider "aws" {
  mock_resource "aws_acm_certificate" { defaults = { arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_acm_certificate_validation" { defaults = { certificate_arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_wafv2_web_acl" { defaults = { arn = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/w/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_s3_bucket" { defaults = { region = "eu-west-1" } }
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "111111111111" } }
  mock_data "aws_region" { defaults = { name = "eu-west-1" } }
}

mock_provider "aws" {
  alias = "edge"
  mock_resource "aws_acm_certificate" { defaults = { arn = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_acm_certificate_validation" { defaults = { certificate_arn = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_wafv2_web_acl" { defaults = { arn = "arn:aws:wafv2:us-east-1:111111111111:global/webacl/e/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_s3_bucket" { defaults = { region = "us-east-1" } }
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "111111111111" } }
  mock_data "aws_region" { defaults = { name = "eu-central-1" } }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_region" { defaults = { name = "eu-west-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

# As in markets.tftest.hcl: a mocked plan has to be told what the database and alarms modules return.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.eu-west-1.rds.amazonaws.com", port = 5432, database_name = "club", security_group_id = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:eu-west-1:111111111111:db:zuz", instance_identifier = "zuz", replica_address = null
    master_user_secret_arn = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:rds-master-AbCdEf"
  }
}

override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-pages", tickets_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-tickets"
    kms_key_arn     = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    dashboard_names = ["zuz-money-path", "zuz-infrastructure"], alarm_descriptions = []
  }
}

# The backup vaults validate their key ARNs at plan time, so the two backup keys (one per region) are told what the kms module returns.
override_module {
  target  = module.kms_backup
  outputs = { key_arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-00000000000b", key_id = "00000000-0000-0000-0000-00000000000b", alias_name = "alias/zuz-backup" }
}

override_module {
  target  = module.kms_backup_dr
  outputs = { key_arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-00000000000d", key_id = "00000000-0000-0000-0000-00000000000d", alias_name = "alias/zuz-backup-dr" }
}

variables {
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
  ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  webhook_provider_cidrs  = ["198.51.100.0/24"]
  admin_oidc_issuer       = "https://identitycenter.example/oidc"
  admin_oidc_client_id    = "zuz-admin"
  admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  image_digests = {
    api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  }
}


# The kms module's statement is read from the module itself (its policy document is mocked, so statements are read, not JSON).
run "kms_module_grants_only_the_listed_roots" {
  command = plan
  module { source = "./modules/kms" }
  variables {
    name              = "zuz-test"
    description       = "test"
    cross_account_ids = ["222222222222"]
  }
  assert {
    condition     = [for st in data.aws_iam_policy_document.key.statement : st.sid if st.sid == "CrossAccountBackupCopy"] == ["CrossAccountBackupCopy"]
    error_message = "the kms module adds exactly one CrossAccountBackupCopy statement when cross_account_ids is set"
  }
  assert {
    condition     = flatten([for st in data.aws_iam_policy_document.key.statement : [for p in st.principals : p.identifiers] if st.sid == "CrossAccountBackupCopy"]) == ["arn:aws:iam::222222222222:root"]
    error_message = "the statement names the listed account's root and nothing else"
  }
}

run "kms_module_without_ids_has_no_cross_account_statement" {
  command = plan
  module { source = "./modules/kms" }
  variables {
    name        = "zuz-test"
    description = "test"
  }
  assert {
    condition     = length([for st in data.aws_iam_policy_document.key.statement : st.sid if st.sid == "CrossAccountBackupCopy"]) == 0
    error_message = "no cross_account_ids, no CrossAccountBackupCopy statement"
  }
}

run "prod_shares_only_kms_rds_with_club_shared" {
  command = plan
  module { source = "./envs/prod" }
  plan_options { target = [terraform_data.shared_account_differs, module.kms_rds, module.kms_secrets, module.kms_logs, module.kms_backup, module.kms_backup_dr] }
  # A targeted plan leaves module outputs unknown, so module.kms_*.cross_account_ids cannot be read here (T-1341). The wiring is read from
  # the source instead: each module "kms_*" block passes its own key of the local map, and the map's rds entry is [var.shared_account_id].
  # kms_backup and kms_backup_dr are overridden in this file, so they rely on this check and the local-map assert below.
  assert {
    condition = length(local.kms_cross_account_ids) == 5 && alltrue([
      for k in keys(local.kms_cross_account_ids) :
      can(regex("module \"kms_${k}\" \\{[^}]*\\n  cross_account_ids += *local\\.kms_cross_account_ids\\.${k}\\n", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", "")))
    ])
    error_message = "each module \"kms_*\" in envs/prod passes cross_account_ids = local.kms_cross_account_ids.<its own key>"
  }
  assert {
    condition     = local.kms_cross_account_ids.rds == [var.shared_account_id] && can(regex("kms_cross_account_ids = \\{[^}]*\\n    rds +  = \\[var\\.shared_account_id\\]\\n", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", "")))
    error_message = "the rds entry is [var.shared_account_id]"
  }
  assert {
    condition     = local.kms_cross_account_ids == { rds = ["222222222222"], backup = [], backup_dr = [], logs = [], secrets = [] }
    error_message = "only module.kms_rds is shared, and only with shared_account_id; kms_backup, kms_backup_dr, kms_logs and kms_secrets are not"
  }
  assert {
    condition     = alltrue([for k, ids in local.kms_cross_account_ids : !contains(ids, var.account_id) && !contains(ids, "*")])
    error_message = "no key names prod itself, or *, as a cross-account principal"
  }
}

run "shared_account_id_equal_to_account_id_is_refused" {
  command = plan
  module { source = "./envs/prod" }
  variables { shared_account_id = "111111111111" }
  plan_options { target = [terraform_data.shared_account_differs] }
  expect_failures = [terraform_data.shared_account_differs]
}

# T-1343: kms_rds's narrowing toggle. A targeted plan leaves module outputs unknown, so the local the module receives is read here and
# the module's own output (empty unless narrowed) in kms.tftest.hcl. Off by default (T-1331's broad statement); on, the kms:ViaService values are backup and rds in the
# key's region (var.region) and in the copy destination's region (read from locked_backup_vault_arn, eu-central-1 in the fixture).
run "kms_rds_is_not_narrowed_by_default" {
  command = plan
  module { source = "./envs/prod" }
  plan_options { target = [module.kms_rds] }
  assert {
    condition     = var.kms_cross_account_narrow == false && can(regex("\\n  cross_account_narrow +\\= var\\.kms_cross_account_narrow\\n", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", "")))
    error_message = "kms_cross_account_narrow defaults to false and is what module.kms_rds gets, so its cross_account_via_services output is [] (modules/kms: kms.tftest.hcl)"
  }
}

run "kms_rds_narrowed_names_backup_and_rds_in_both_regions" {
  command = plan
  module { source = "./envs/prod" }
  variables { kms_cross_account_narrow = true }
  plan_options { target = [module.kms_rds] }
  assert {
    condition = toset(local.kms_cross_account_via_services) == toset([
      "backup.eu-west-1.amazonaws.com", "rds.eu-west-1.amazonaws.com", "backup.eu-central-1.amazonaws.com", "rds.eu-central-1.amazonaws.com"
    ]) && length(local.kms_cross_account_via_services) == 4
    error_message = "narrowed: exactly backup and rds in eu-west-1 (var.region) and eu-central-1 (the vault's region)"
  }
}

# Same region for the key and the destination: no duplicate values (the module's statement would still be valid, but a duplicate is noise).
run "kms_rds_narrowed_in_one_region_lists_two_values" {
  command = plan
  module { source = "./envs/prod" }
  variables {
    kms_cross_account_narrow = true
    locked_backup_vault_arn  = "arn:aws:backup:eu-west-1:222222222222:backup-vault:zuz-locked"
  }
  plan_options { target = [module.kms_rds] }
  assert {
    condition     = toset(local.kms_cross_account_via_services) == toset(["backup.eu-west-1.amazonaws.com", "rds.eu-west-1.amazonaws.com"]) && length(local.kms_cross_account_via_services) == 2
    error_message = "one region: backup and rds once each"
  }
}

# A malformed locked_backup_vault_arn (empty, too few fields, a non-numeric account) is refused on the variable, toggle on or off, so the
# region read from it (field four) can never be a wrapped-around or missing value.
run "malformed_locked_vault_arn_is_refused" {
  command = plan
  module { source = "./envs/prod" }
  variables { locked_backup_vault_arn = "arn:aws:backup:eu-central-1" }
  plan_options { target = [module.kms_rds] }
  expect_failures = [var.locked_backup_vault_arn]
}

run "empty_locked_vault_arn_is_refused_with_the_toggle_off" {
  command = plan
  module { source = "./envs/prod" }
  variables { locked_backup_vault_arn = "" }
  plan_options { target = [module.kms_rds] }
  expect_failures = [var.locked_backup_vault_arn]
}

# Wiring read from the source (targeted plans leave some module outputs unknown, see above). Comments are stripped first, so a
# commented-out block can neither satisfy nor spoil a check; cross_account_ids appears once per module "kms_*" (five), once in the
# local map's name and in its uses (one definition, five reads), and only kms_rds takes the narrowing inputs.
run "kms_wiring_in_the_prod_root_source" {
  command = plan
  module { source = "./envs/prod" }
  plan_options { target = [module.kms_rds] }
  assert {
    condition     = local.kms_cross_account_ids != null && length(regexall("\\n  cross_account_ids +=", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", ""))) == 5
    error_message = "envs/prod/main.tf passes cross_account_ids exactly five times (one per module \"kms_*\"), comments ignored"
  }
  assert {
    condition     = local.kms_cross_account_ids != null && length(regexall("cross_account_ids", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", ""))) == 11
    error_message = "cross_account_ids appears exactly 11 times in envs/prod/main.tf (five arguments, five local.kms_cross_account_ids.<key> reads, one local), comments ignored"
  }
  assert {
    condition     = local.kms_cross_account_ids != null && can(regex("module \"kms_rds\" \\{[^}]*\\n  cross_account_narrow +\\= var\\.kms_cross_account_narrow\\n  cross_account_via_services += local\\.kms_cross_account_via_services\\n", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", ""))) && length(regexall("cross_account_narrow", replace(file("envs/prod/main.tf"), "/(?m)^[ \\t]*#[^\\n]*/", ""))) == 2
    error_message = "only module.kms_rds takes cross_account_narrow = var.kms_cross_account_narrow and the via-services local"
  }
}
