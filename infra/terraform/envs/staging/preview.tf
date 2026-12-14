# Support for per-PR preview environments (infra/preview, T-0010).
#
# 1. A "db-tool" Fargate task definition (psql in the official Postgres image, copied into private ECR by digest, T-1546) that infra/preview
#    runs with `aws ecs run-task` to CREATE / DROP a per-PR database on this RDS instance. It
#    runs inside the VPC with the RDS-managed master secret, so neither GitHub runners nor
#    Terraform ever see a database password.
# 2. SSM parameters that export everything the preview root needs, so previews never read this
#    root's state file.

resource "aws_cloudwatch_log_group" "db_tool" {
  name              = "/zuz/${local.name}-db-tool"
  retention_in_days = 30
  kms_key_id        = module.kms_logs.key_arn
}

resource "aws_security_group" "db_tool" {
  name        = "${local.name}-db-tool"
  description = "One-off psql tasks for preview databases"
  vpc_id      = module.network.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "db_tool_postgres" {
  security_group_id            = aws_security_group.db_tool.id
  description                  = "Postgres"
  referenced_security_group_id = module.rds.security_group_id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

# Image pulls and log delivery go through the ECR/Logs interface endpoints.
resource "aws_vpc_security_group_egress_rule" "db_tool_https" {
  security_group_id = aws_security_group.db_tool.id
  description       = "HTTPS to VPC endpoints"
  cidr_ipv4         = module.network.vpc_cidr
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

# T-1546: the db-tool image is in private ECR (zuz/migrate since T-1558), whose layers ECR serves from S3 at public addresses, as for the
# migrate task (T-1545): tcp 443 to the S3 gateway endpoint's prefix list. A new rule beside the two above; the group is not replaced. Not
# 0.0.0.0/0 (owner decision 2026-12-14): this is the group of the task that holds the database's master credentials.
resource "aws_vpc_security_group_egress_rule" "db_tool_s3" {
  security_group_id = aws_security_group.db_tool.id
  description       = "HTTPS to S3 through the gateway endpoint (image layers)"
  prefix_list_id    = module.network.s3_prefix_list_id
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_db_tool" {
  security_group_id            = module.rds.security_group_id
  description                  = "Postgres from the preview db-tool"
  referenced_security_group_id = aws_security_group.db_tool.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "db_tool_execution" {
  name                 = "${local.name}-db-tool-execution"
  assume_role_policy   = data.aws_iam_policy_document.ecs_tasks_trust.json
  permissions_boundary = aws_iam_policy.deploy_boundary.arn # T-0039
}

resource "aws_iam_role_policy_attachment" "db_tool_execution" {
  role       = aws_iam_role.db_tool_execution.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "db_tool_execution" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [module.rds.master_user_secret_arn]
  }

  statement {
    actions   = ["kms:Decrypt"]
    resources = [module.kms_rds.key_arn, module.kms_logs.key_arn]
  }
}

resource "aws_iam_role_policy" "db_tool_execution" {
  name   = "master-secret"
  role   = aws_iam_role.db_tool_execution.id
  policy = data.aws_iam_policy_document.db_tool_execution.json
}

# T-1558: the image is zuz/migrate, the release's own database-preparation image, by the release's migrate digest (the expression module.migrate
# uses). It installs postgresql-client (psql), has no ENTRYPOINT (so the command overrides of infra/preview/scripts/preview-db.sh run as
# given), runs as USER node with HOME=/tmp, and passes the release's Inspector gate. It replaces the private mirror of the official
# Postgres image (T-1546, T-1555): every official Debian postgres image ships a gosu binary whose go/stdlib has CVE-2026-39821, which the
# gate blocks and no newer image fixes. The task therefore follows the releases: a new migrate digest is a new revision of this task
# definition (and nothing else here changes). It does not depend on module.migrate, so deploy.yml's migrate-only plan (-target=module.migrate)
# never includes it (tools/db-tool-image.test.mjs walks the dependencies). The execution role pulls with the managed ECS execution policy,
# like every other execution role here; the repository's Pull statement names zuz-staging-*-execution, which this role
# (zuz-staging-db-tool-execution) matches. Not public.ecr.aws: it has no VPC endpoint and serves layers from CloudFront, which this task's group
# cannot reach.
resource "aws_ecs_task_definition" "db_tool" {
  family                   = "${local.name}-db-tool"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.db_tool_execution.arn

  container_definitions = jsonencode([
    {
      name      = "psql"
      image     = "${var.ecr_registry}/zuz/migrate@${var.image_digests["migrate"]}"
      essential = true
      command   = ["psql", "--version"] # overridden per run by infra/preview/scripts/preview-db.sh
      environment = [
        { name = "PGHOST", value = module.rds.address },
        { name = "PGPORT", value = tostring(module.rds.port) },
        { name = "PGDATABASE", value = "postgres" },
        { name = "PGSSLMODE", value = "require" },
      ]
      secrets = [
        { name = "PGUSER", valueFrom = "${module.rds.master_user_secret_arn}:username::" },
        { name = "PGPASSWORD", valueFrom = "${module.rds.master_user_secret_arn}:password::" },
      ]
      readonlyRootFilesystem = true
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.db_tool.name
          awslogs-region        = var.region
          awslogs-stream-prefix = "run"
        }
      }
    }
  ])
}

locals {
  preview_exports = {
    cluster_arn                = aws_ecs_cluster.this.arn
    cluster_name               = aws_ecs_cluster.this.name
    vpc_id                     = module.network.vpc_id
    private_subnet_ids         = join(",", module.network.private_subnet_ids)
    https_listener_arn         = module.alb.https_listener_arn
    alb_security_group_id      = module.alb.security_group_id
    alb_dns_name               = module.alb.dns_name
    alb_zone_id                = module.alb.zone_id
    rds_security_group_id      = module.rds.security_group_id
    rds_address                = module.rds.address
    rds_port                   = tostring(module.rds.port)
    log_kms_key_arn            = module.kms_logs.key_arn
    secrets_kms_key_arn        = module.kms_secrets.key_arn
    db_app_password_secret_arn = module.secrets.arns["db-app-password"]
    jwt_signing_key_secret_arn = module.secrets.arns["jwt-signing-key"]
    pii_data_key_secret_arn    = module.secrets.arns["pii-data-key"]
    pii_index_key_secret_arn   = module.secrets.arns["pii-index-key"]
    staff_jwks_secret_arn      = module.secrets.arns["staff-jwks"]
    db_tool_task_definition    = aws_ecs_task_definition.db_tool.family
    db_tool_security_group_id  = aws_security_group.db_tool.id
    # T-1556: the previews migrate their databases with this task (infra/preview/scripts/preview-db.sh migrate); the family runs its latest
    # revision, as the db-tool does, so each release's migrate image reaches them without a new export.
    migrate_task_definition   = module.migrate.task_definition_family
    migrate_security_group_id = module.migrate.security_group_id
    # T-1319: the previews' own source registry, not the release replica in staging's region (which has no zuz-preview/* repositories).
    ecr_registry   = var.preview_ecr_registry
    hosted_zone_id = var.hosted_zone_id
    domain         = var.domain
  }
}

resource "aws_ssm_parameter" "preview" {
  for_each = local.preview_exports

  name  = "/zuz/staging/preview/${each.key}"
  type  = "String"
  value = each.value
  tier  = "Standard"
}
