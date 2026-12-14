# Postgres 16 on RDS: Multi-AZ (var.multi_az, default true; staging passes false, T-1540), gp3, encrypted with a CMK, 35-day PITR, enhanced monitoring,
# Performance Insights, forced TLS, optional read replica. The master password is generated and
# rotated by RDS inside Secrets Manager (manage_master_user_password), so no password exists in
# tfvars or state. Reachable only from the security groups listed in allowed_security_group_ids.

resource "aws_db_subnet_group" "this" {
  name        = var.name
  description = "${var.name} isolated database subnets"
  subnet_ids  = var.subnet_ids
  tags        = merge(var.tags, { Name = var.name })
}

resource "aws_db_parameter_group" "this" {
  name        = var.name
  family      = "postgres${split(".", var.engine_version)[0]}"
  description = "${var.name}: TLS required, slow-query logging, pg_stat_statements"
  tags        = var.tags

  # T-1557: every parameter states its apply_method, and it is the one AWS reads back, because the provider keeps what DescribeDBParameters
  # returns and compares it with the configuration (so a method AWS does not read back is an in-place update on every plan). rds.force_ssl
  # reads back pending-reboot (staging, 2026-12-14: configured with the default `immediate`, read back `pending-reboot` right after an apply, a
  # diff on every plan that stopped deploy.yml's migrate-only plan). The value is unchanged (1). apply_method only
  # says when a CHANGED value reaches an already-running instance; the instance takes the group's value at creation, and a group attached at
  # creation is in effect without a reboot, so this reflects the stored state and loosens nothing. Add new parameters with the method AWS
  # reports for them (tests/rds.tftest.hcl pins the table).
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  parameter {
    name         = "log_min_duration_statement"
    value        = "1000"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_connections"
    value        = "1"
    apply_method = "immediate"
  }

  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
}

resource "aws_security_group" "this" {
  name        = "${var.name}-postgres"
  description = "Postgres from application security groups only"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = "${var.name}-postgres" })
}

resource "aws_vpc_security_group_ingress_rule" "apps" {
  for_each = toset(var.allowed_security_group_ids)

  security_group_id            = aws_security_group.this.id
  description                  = "Postgres from ${each.key}"
  referenced_security_group_id = each.key
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

data "aws_iam_policy_document" "monitoring_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["monitoring.rds.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "monitoring" {
  name                 = "${var.name}-rds-monitoring"
  assume_role_policy   = data.aws_iam_policy_document.monitoring_trust.json
  permissions_boundary = var.permissions_boundary_arn
  tags                 = var.tags
}

resource "aws_iam_role_policy_attachment" "monitoring" {
  role       = aws_iam_role.monitoring.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

resource "aws_db_instance" "this" {
  identifier = var.name

  engine                      = "postgres"
  engine_version              = var.engine_version
  instance_class              = var.instance_class
  allow_major_version_upgrade = false
  auto_minor_version_upgrade  = true

  db_name  = var.database_name
  username = var.master_username
  port     = 5432

  manage_master_user_password   = true
  master_user_secret_kms_key_id = var.kms_key_arn

  storage_type          = "gp3"
  allocated_storage     = var.allocated_storage
  max_allocated_storage = var.max_allocated_storage
  storage_encrypted     = true
  kms_key_id            = var.kms_key_arn

  multi_az               = var.multi_az
  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.this.id]
  publicly_accessible    = false
  parameter_group_name   = aws_db_parameter_group.this.name

  backup_retention_period   = var.backup_retention_period
  backup_window             = var.backup_window
  maintenance_window        = var.maintenance_window
  copy_tags_to_snapshot     = true
  delete_automated_backups  = false
  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = var.skip_final_snapshot
  final_snapshot_identifier = var.skip_final_snapshot ? null : "${var.name}-final"

  iam_database_authentication_enabled   = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = var.kms_key_arn
  performance_insights_retention_period = var.performance_insights_retention_period
  monitoring_interval                   = 60
  monitoring_role_arn                   = aws_iam_role.monitoring.arn
  enabled_cloudwatch_logs_exports       = ["postgresql", "upgrade"]

  tags = merge(var.tags, { Name = var.name })
}

# Same-region read replica for reporting and reconciliation reads. A same-region replica of an
# encrypted instance always uses the source's CMK, so kms_key_id is inherited.
resource "aws_db_instance" "replica" {
  count = var.create_read_replica ? 1 : 0

  identifier          = "${var.name}-replica"
  replicate_source_db = aws_db_instance.this.identifier
  instance_class      = coalesce(var.replica_instance_class, var.instance_class)

  storage_type          = "gp3"
  storage_encrypted     = true
  max_allocated_storage = var.max_allocated_storage

  vpc_security_group_ids = [aws_security_group.this.id]
  publicly_accessible    = false
  parameter_group_name   = aws_db_parameter_group.this.name
  multi_az               = false

  backup_retention_period = 7
  copy_tags_to_snapshot   = true
  deletion_protection     = var.deletion_protection
  skip_final_snapshot     = true

  iam_database_authentication_enabled   = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = var.kms_key_arn
  performance_insights_retention_period = var.performance_insights_retention_period
  monitoring_interval                   = 60
  monitoring_role_arn                   = aws_iam_role.monitoring.arn
  enabled_cloudwatch_logs_exports       = ["postgresql", "upgrade"]
  auto_minor_version_upgrade            = true

  tags = merge(var.tags, { Name = "${var.name}-replica" })
}

# T-0019: the boundary on each role this module creates, keyed by the role's resource name, so a root's tests can see
# which roles carry one (a root cannot read a child module's resources). Kept next to the roles, in main.tf, because the
# card's file list is main.tf and variables.tf; a new aws_iam_role here must be added to this map.
output "iam_role_permissions_boundaries" {
  description = "Resource name of each aws_iam_role this module creates -> its permissions boundary ARN (null when none)."
  value = {
    monitoring = aws_iam_role.monitoring.permissions_boundary
  }
}
