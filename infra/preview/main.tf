# T-1481: the same root also plans one standing instance (var.standing = true, state key preview/app.tfstate): APP_ENV=preview
# at preview.<staging domain>, never destroyed, its database preview_app never dropped, and the passkey leg on the rpId
# app.zuzime.com that only a preview API accepts. Per-PR stacks below are unchanged.
# Per-PR preview on the staging cluster: one api task and one worker task on this PR's image,
# every provider bound to its simulator (PROVIDER_MODE_DEFAULT=sim), a dedicated Postgres
# database on the shared staging RDS instance and the hostname preview-<pr>.<staging domain>.
# Everything about staging is read from the SSM parameters infra/terraform/envs/staging exports.
# T-0086: the images come from the preview repositories (zuz-preview/<app>), the only ones preview.yml may push to; the release
# repositories (zuz/<app>) are pushed by release.yml alone. T-1534: the standing instance runs the images of zuz-preview-standing/<app>,
# which only preview-app.yml's role (zuz-github-preview-app) can push to, so a pull-request job cannot plant the standing-<sha> image it runs.

locals {
  # T-1481: "app" for the standing instance, the PR number otherwise; it replaces every use of var.pr_number (which is null when standing).
  instance = var.standing ? "app" : tostring(var.pr_number)
  name     = "zuz-preview-${local.instance}"
  # Plain String parameters (no secrets): insecure_value keeps them out of the sensitive taint
  # that would otherwise block their use in for_each keys and counts.
  cfg = { for k, p in data.aws_ssm_parameter.staging : k => p.insecure_value }
  # T-1534: one repository prefix for both containers.
  image_repository = var.standing ? "zuz-preview-standing" : "zuz-preview"
  hostname         = var.standing ? "preview.${local.cfg.domain}" : "preview-${local.instance}.${local.cfg.domain}"
  url              = "https://${local.hostname}"
  db_name          = "preview_${local.instance}"
  # Listener-rule priority: 999 is below every per-PR one (1001 and up).
  listener_priority = var.standing ? 999 : 1000 + var.pr_number
  deploy_arn        = "arn:aws:iam::${var.staging_account_id}:role/${var.assume_role_name}"
  # T-0076 (T-0019): staging's permissions boundary, composed like deploy_arn. Once T-0039 is applied, zuz-deploy may create
  # only roles that carry it, so the api's and worker's execution and task roles name it now. The policy is created by
  # envs/staging (T-0039), which the roll-out applies before any preview runs.
  permissions_boundary_arn = "arn:aws:iam::${var.staging_account_id}:policy/zuz-deploy-boundary"

  tags = merge(
    {
      Project     = "zuz"
      Environment = "preview"
      ManagedBy   = "terraform"
    },
    var.standing ? { Preview = "standing" } : { PullRequest = local.instance },
  )

  # T-1481: the standing API alone takes the passkey leg, on the rpId a preview build uses (owner decision 2026-12-13). The config
  # accepts app.zuzime.com only under APP_ENV development, preview or test; staging and prod keep exactly one rpId each.
  standing_passkey_env = {
    PROVIDER_AUTH_PASSKEY = "webauthn"
    AUTH_RP_ID            = "app.zuzime.com"
    AUTH_ORIGINS          = "https://app.zuzime.com"
  }

  # T-1566: what the migrate task would apply, as a hash of the checkout. The task runs staging's migrate task definition, the RELEASE's zuz/migrate
  # image (`COPY db ./db`, tools/migrate/Dockerfile), never the image of the api/worker tag this stack deploys, so the tag says nothing about the
  # migration. The image digest says too much: release.yml labels every image with its commit, so the digest changes on every release whatever
  # changed. This is the content that image is built from, hashed from the files (path and sha256 of each, sorted): all of db/ (migrations,
  # atlas.sum, prepare.mjs, roles.sql, certs; a superset of the build context on purpose, an extra run is harmless and a missed one is not)
  # and the Dockerfile (Atlas version, base image). A COPY source added to the Dockerfile must be added here (tools/preview-migrate-trigger.test.mjs).
  migrate_content_files = [for f in sort(fileset("${path.module}/../../db", "**")) : "db/${f}:${filesha256("${path.module}/../../db/${f}")}"]
  migrate_content_hash  = sha256(join("\n", concat(local.migrate_content_files, ["tools/migrate/Dockerfile:${filesha256("${path.module}/../../tools/migrate/Dockerfile")}"])))

  # The password is not part of the URL: node-postgres (and libpq) read PGPASSWORD, which the
  # ECS secrets integration injects straight from Secrets Manager.
  database_url = "postgres://club_app@${local.cfg.rds_address}:${local.cfg.rds_port}/${local.db_name}?sslmode=verify-full&sslrootcert=/app/db/certs/rds-global-bundle.pem"

  common_env = {
    NODE_ENV              = "production"
    APP_ENV               = "preview"
    PUBLIC_URL            = local.url
    PROVIDER_MODE_DEFAULT = "sim"
    DATABASE_URL          = local.database_url
    AWS_REGION            = var.region
    TOKEN_ISSUER          = local.url
    JWT_SIGNING_KID       = "zuz-staging-1" # previews share staging's signing key
    MARKET                = "IL"
    PORT                  = "3000"
  }

  # What tells the instances apart: a per-PR stack has PREVIEW_PR and none of the passkey keys; the standing one has PREVIEW_INSTANCE
  # and the three passkey keys, and no PREVIEW_PR.
  instance_env = var.standing ? merge({ PREVIEW_INSTANCE = local.instance }, local.standing_passkey_env) : { PREVIEW_PR = local.instance }

  common_secrets = {
    PGPASSWORD      = local.cfg.db_app_password_secret_arn
    JWT_SIGNING_KEY = local.cfg.jwt_signing_key_secret_arn
    PII_DATA_KEY    = local.cfg.pii_data_key_secret_arn
    PII_INDEX_KEY   = local.cfg.pii_index_key_secret_arn
    STAFF_JWKS      = local.cfg.staff_jwks_secret_arn
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.staging_account_id]
  assume_role {
    role_arn     = local.deploy_arn
    session_name = "terraform-preview-${local.instance}"
  }
  default_tags {
    tags = local.tags
  }
}

# Route 53 lives in club-shared and is written with the caller's own (CI role) credentials.
provider "aws" {
  alias               = "dns"
  region              = var.region
  allowed_account_ids = [var.shared_account_id]
}

data "aws_ssm_parameter" "staging" {
  for_each = toset([
    "cluster_arn", "cluster_name", "vpc_id", "private_subnet_ids",
    "https_listener_arn", "alb_security_group_id", "alb_dns_name", "alb_zone_id",
    "rds_security_group_id", "rds_address", "rds_port",
    "log_kms_key_arn", "secrets_kms_key_arn",
    "db_app_password_secret_arn", "jwt_signing_key_secret_arn",
    "pii_data_key_secret_arn", "pii_index_key_secret_arn", "staff_jwks_secret_arn",
    "db_tool_task_definition", "db_tool_security_group_id",
    "migrate_task_definition", "migrate_security_group_id",
    "ecr_registry", "hosted_zone_id", "domain",
  ])

  name = "/zuz/staging/preview/${each.key}"
}

# ---- database ----------------------------------------------------------------------------------

# CREATE DATABASE / DROP DATABASE run as a one-off Fargate task inside the VPC (see README for
# why not the postgresql provider). Every value the destroy-time provisioner needs is a trigger.
# Per-PR states made before count was added hold null_resource.database without an index; without this move a plan would destroy
# (drop) and recreate every open PR's database.
moved {
  from = null_resource.database
  to   = null_resource.database[0]
}

resource "null_resource" "database" {
  count = var.standing ? 0 : 1

  triggers = {
    db_name         = local.db_name
    cluster         = local.cfg.cluster_arn
    task_definition = local.cfg.db_tool_task_definition
    subnets         = local.cfg.private_subnet_ids
    security_group  = local.cfg.db_tool_security_group_id
    region          = var.region
    role_arn        = local.deploy_arn
    script          = filesha256("${path.module}/scripts/preview-db.sh")
  }

  provisioner "local-exec" {
    command = "${path.module}/scripts/preview-db.sh create"
    environment = {
      PREVIEW_DB_NAME        = self.triggers.db_name
      PREVIEW_CLUSTER        = self.triggers.cluster
      PREVIEW_TASK_DEF       = self.triggers.task_definition
      PREVIEW_SUBNETS        = self.triggers.subnets
      PREVIEW_SECURITY_GROUP = self.triggers.security_group
      PREVIEW_REGION         = self.triggers.region
      PREVIEW_ROLE_ARN       = self.triggers.role_arn
    }
  }

  provisioner "local-exec" {
    when    = destroy
    command = "${path.module}/scripts/preview-db.sh drop"
    environment = {
      PREVIEW_DB_NAME        = self.triggers.db_name
      PREVIEW_CLUSTER        = self.triggers.cluster
      PREVIEW_TASK_DEF       = self.triggers.task_definition
      PREVIEW_SUBNETS        = self.triggers.subnets
      PREVIEW_SECURITY_GROUP = self.triggers.security_group
      PREVIEW_REGION         = self.triggers.region
      PREVIEW_ROLE_ARN       = self.triggers.role_arn
    }
  }

  # T-1481 edits preview-db.sh; without this its new hash would replace (drop, then create) every open PR's database. The
  # destroy provisioner runs the script file on disk, so the stored hash is not needed; every other trigger still replaces.
  lifecycle {
    ignore_changes = [triggers["script"]]
  }
}

# T-1481: the standing database is never dropped. Create provisioner only (no destroy provisioner, and preview-db.sh refuses to
# drop preview_app anyway); prevent_destroy fails a plan that would remove or replace it, and ignore_changes keeps a later change
# of the script hash or of the db-tool task definition from replacing it. Dropping preview_app is a person's job.
resource "null_resource" "standing_database" {
  count = var.standing ? 1 : 0

  triggers = {
    db_name         = local.db_name
    cluster         = local.cfg.cluster_arn
    task_definition = local.cfg.db_tool_task_definition
    subnets         = local.cfg.private_subnet_ids
    security_group  = local.cfg.db_tool_security_group_id
    region          = var.region
    role_arn        = local.deploy_arn
    script          = filesha256("${path.module}/scripts/preview-db.sh")
  }

  provisioner "local-exec" {
    command = "${path.module}/scripts/preview-db.sh create"
    environment = {
      PREVIEW_DB_NAME        = self.triggers.db_name
      PREVIEW_CLUSTER        = self.triggers.cluster
      PREVIEW_TASK_DEF       = self.triggers.task_definition
      PREVIEW_SUBNETS        = self.triggers.subnets
      PREVIEW_SECURITY_GROUP = self.triggers.security_group
      PREVIEW_REGION         = self.triggers.region
      PREVIEW_ROLE_ARN       = self.triggers.role_arn
    }
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [triggers]
  }
}

# T-1556: the database exists but is EMPTY, and nothing in the api or worker image migrates it (the boot-time migrate switch this stack used to set had no reader:
# migrations moved to the separate zuz/migrate image, T-0044), so the api exited at boot with `relation "ops.flag_state" does not exist`.
# This runs staging's migrate task definition (db/prepare.mjs on the release's zuz/migrate image: roles, passwords and grants, then every schema,
# each step safe to repeat) against THIS stack's database through a container-environment override, PGDATABASE=<db_name>, between the
# database and the services. Why the release's image and not the PR's: the task holds the master credentials, so only a release-built image
# may run there (a pull request's own code must not); a migration newer than the last release reaches a preview with that release.
# preview-db.sh refuses every name but preview_app and preview_<digits>, so this can never be pointed at staging's own database (club).
# A create provisioner only: replacing or destroying it changes no database, so it carries neither prevent_destroy nor ignore_changes. A failed run
# taints it, and the next apply runs it again before the services are touched.
# T-1566: it used to be keyed on the api/worker image tag, so every deploy re-ran the task (about 5 minutes) with the same release image against a
# schema it had already migrated. It now runs when its outcome could differ: on the first apply; when the database is new or was replaced (database_id:
# an empty database is not migrated); when the database name changes; when the content of db/ or the migrate Dockerfile changes (db_content); and when
# the task's wiring changes (cluster, family, subnets, group, region, role). Not on the image digest (it changes on every release) and not on the tag.
# Accepted lag: a push that adds a migration is migrated by the release that is current at that moment, and the release that carries it reaches the
# preview only when one of those triggers fires again or someone runs preview-app with remigrate=true (-replace=null_resource.migrate); README.
# The standing database's own resource ignores its triggers and is created once.
resource "null_resource" "migrate" {
  triggers = {
    db_name         = local.db_name
    database_id     = one(concat(null_resource.database[*].id, null_resource.standing_database[*].id))
    db_content      = local.migrate_content_hash
    cluster         = local.cfg.cluster_arn
    task_definition = local.cfg.migrate_task_definition
    subnets         = local.cfg.private_subnet_ids
    security_group  = local.cfg.migrate_security_group_id
    region          = var.region
    role_arn        = local.deploy_arn
  }

  provisioner "local-exec" {
    command = "${path.module}/scripts/preview-db.sh migrate"
    environment = {
      PREVIEW_DB_NAME        = self.triggers.db_name
      PREVIEW_CLUSTER        = self.triggers.cluster
      PREVIEW_TASK_DEF       = self.triggers.task_definition
      PREVIEW_SUBNETS        = self.triggers.subnets
      PREVIEW_SECURITY_GROUP = self.triggers.security_group
      PREVIEW_REGION         = self.triggers.region
      PREVIEW_ROLE_ARN       = self.triggers.role_arn
    }
  }

  depends_on = [null_resource.database, null_resource.standing_database]
}

# ---- services ----------------------------------------------------------------------------------

module "api" {
  source = "../terraform/modules/ecs-service"

  name                       = "${local.name}-api"
  cluster_arn                = local.cfg.cluster_arn
  cluster_name               = local.cfg.cluster_name
  vpc_id                     = local.cfg.vpc_id
  subnet_ids                 = split(",", local.cfg.private_subnet_ids)
  image                      = "${local.cfg.ecr_registry}/${local.image_repository}/api:${var.image_tag}"
  cpu                        = 512
  memory                     = 1024
  desired_count              = 1
  min_capacity               = 1
  max_capacity               = 2
  environment                = merge(local.common_env, local.instance_env, { SERVICE_ROLE = "api" })
  secrets                    = local.common_secrets
  secret_kms_key_arns        = [local.cfg.secrets_kms_key_arn]
  database_access            = true
  database_security_group_id = local.cfg.rds_security_group_id
  log_kms_key_arn            = local.cfg.log_kms_key_arn
  log_retention_days         = 7
  tags                       = local.tags
  permissions_boundary_arn   = local.permissions_boundary_arn

  ingress = {
    listener_arn          = local.cfg.https_listener_arn
    alb_security_group_id = local.cfg.alb_security_group_id
    host_headers          = [local.hostname]
    priority              = local.listener_priority
    health_check_path     = "/v1/status"
  }

  depends_on = [null_resource.database, null_resource.standing_database, null_resource.migrate]
}

module "worker" {
  source = "../terraform/modules/ecs-service"

  name                       = "${local.name}-worker"
  cluster_arn                = local.cfg.cluster_arn
  cluster_name               = local.cfg.cluster_name
  vpc_id                     = local.cfg.vpc_id
  subnet_ids                 = split(",", local.cfg.private_subnet_ids)
  image                      = "${local.cfg.ecr_registry}/${local.image_repository}/worker:${var.image_tag}"
  cpu                        = 256
  memory                     = 512
  desired_count              = 1
  min_capacity               = 1
  max_capacity               = 1
  environment                = merge(local.common_env, local.instance_env, { SERVICE_ROLE = "worker" })
  secrets                    = local.common_secrets
  secret_kms_key_arns        = [local.cfg.secrets_kms_key_arn]
  database_access            = true
  database_security_group_id = local.cfg.rds_security_group_id
  log_kms_key_arn            = local.cfg.log_kms_key_arn
  log_retention_days         = 7
  tags                       = local.tags
  permissions_boundary_arn   = local.permissions_boundary_arn

  depends_on = [null_resource.database, null_resource.standing_database, null_resource.migrate]
}

resource "aws_vpc_security_group_ingress_rule" "db_from_preview" {
  for_each = {
    api    = module.api.security_group_id
    worker = module.worker.security_group_id
  }

  security_group_id            = local.cfg.rds_security_group_id
  description                  = "Postgres from ${local.name}-${each.key}"
  referenced_security_group_id = each.value
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

# ---- DNS ---------------------------------------------------------------------------------------

resource "aws_route53_record" "preview" {
  provider = aws.dns

  zone_id = local.cfg.hosted_zone_id
  name    = local.hostname
  type    = "A"
  alias {
    name                   = local.cfg.alb_dns_name
    zone_id                = local.cfg.alb_zone_id
    evaluate_target_health = false
  }
}
