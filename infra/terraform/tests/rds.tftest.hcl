# Plan-mode checks for modules/rds against a mocked AWS provider.

mock_provider "aws" {
  # Policy documents are validated as JSON at plan time, so the mock must return real JSON.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  name        = "zuz-test"
  vpc_id      = "vpc-00000000000000000"
  subnet_ids  = ["subnet-0000000000000000a", "subnet-0000000000000000b", "subnet-0000000000000000c"]
  kms_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000000"
}

run "prod_defaults" {
  command = plan

  module {
    source = "./modules/rds"
  }

  assert {
    condition     = aws_db_instance.this.storage_encrypted == true && aws_db_instance.this.kms_key_id == var.kms_key_arn
    error_message = "storage must be encrypted with the environment CMK"
  }

  assert {
    condition     = aws_db_instance.this.multi_az == true
    error_message = "primary must be Multi-AZ"
  }

  assert {
    condition     = aws_db_instance.this.backup_retention_period == 35
    error_message = "PITR window must be 35 days"
  }

  assert {
    condition     = aws_db_instance.this.publicly_accessible == false
    error_message = "the database must never be publicly accessible"
  }

  assert {
    condition     = aws_db_instance.this.engine == "postgres" && startswith(aws_db_instance.this.engine_version, "16")
    error_message = "engine must be Postgres 16"
  }

  assert {
    condition     = aws_db_instance.this.instance_class == "db.r7g.large" && aws_db_instance.this.storage_type == "gp3" && aws_db_instance.this.allocated_storage == 200
    error_message = "pilot sizing is db.r7g.large, gp3, 200 GB"
  }

  assert {
    condition     = aws_db_instance.this.manage_master_user_password == true && aws_db_instance.this.password == null
    error_message = "the master password must be managed by RDS in Secrets Manager, never set in Terraform"
  }

  assert {
    condition     = aws_db_instance.this.deletion_protection == true && aws_db_instance.this.skip_final_snapshot == false
    error_message = "prod defaults keep deletion protection and a final snapshot"
  }

  assert {
    condition     = aws_db_instance.this.performance_insights_enabled == true && aws_db_instance.this.performance_insights_kms_key_id == var.kms_key_arn
    error_message = "Performance Insights must be on and CMK-encrypted"
  }

  assert {
    condition     = length(aws_db_instance.replica) == 1 && aws_db_instance.replica[0].publicly_accessible == false && aws_db_instance.replica[0].storage_encrypted == true
    error_message = "a private, encrypted read replica is part of the prod layout"
  }

  assert {
    condition     = one([for p in aws_db_parameter_group.this.parameter : p.value if p.name == "rds.force_ssl"]) == "1"
    error_message = "TLS must be forced at the parameter-group level"
  }
}

run "security_group_only_from_listed_groups" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    allowed_security_group_ids = ["sg-0000000000000000a", "sg-0000000000000000b"]
    create_read_replica        = false
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.apps) == 2
    error_message = "one 5432 rule per allowed security group"
  }

  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.apps : r.from_port == 5432 && r.to_port == 5432 && r.cidr_ipv4 == null])
    error_message = "ingress must be security-group based, never CIDR based"
  }

  assert {
    condition     = length(aws_db_instance.replica) == 0
    error_message = "replica is optional"
  }
}

# T-1540: staging runs a single-AZ database (staging-rds.tftest.hcl) and prod is unchanged. prod_defaults above pins the module's default
# (Multi-AZ); this pins that envs/prod's `module "rds"` passes no multi_az of its own, so the default is what prod gets, and that the
# module's default is still true.
run "prod_root_keeps_the_multi_az_default" {
  command = plan

  module {
    source = "./modules/rds"
  }

  assert {
    condition     = var.multi_az == true
    error_message = "modules/rds must default to Multi-AZ (prod relies on it, T-1540)"
  }

  assert {
    condition     = var.multi_az == true && !strcontains(regex("module \"rds\" \\{(?s:.*?)\\n\\}", file("envs/prod/main.tf")), "multi_az")
    error_message = "envs/prod's module \"rds\" must not pass multi_az: prod stays Multi-AZ through the module default (T-1540)"
  }
}

# T-1557: every `parameter` block of the group states its apply_method, and the state it states is the one AWS reads back, or the plan shows
# an in-place update of the group on every run (staging 2026-12-14: `rds.force_ssl` configured with the provider's default `immediate`,
# read back by DescribeDBParameters as `pending-reboot`, so deploy.yml's migrate-only plan, which allows one change, stopped on the group).
# The provider stores whatever AWS returns, so a method AWS does not read back for that parameter never converges. A mocked plan cannot see
# AWS's reply: the expected method of each parameter is therefore pinned here (rds.force_ssl and shared_preload_libraries read back
# pending-reboot; the two log settings are dynamic and read back immediate), and the source is read so that no block relies on the provider
# default again (the default is how force_ssl drifted). A new parameter must be added to this table with the method AWS reports for it.
run "every_parameter_states_the_apply_method_aws_reads_back" {
  command = plan

  module {
    source = "./modules/rds"
  }

  assert {
    condition = {
      for p in aws_db_parameter_group.this.parameter : p.name => p.apply_method
      } == {
      "rds.force_ssl"              = "pending-reboot"
      "shared_preload_libraries"   = "pending-reboot"
      "log_min_duration_statement" = "immediate"
      "log_connections"            = "immediate"
    }
    error_message = "each parameter must carry the apply_method AWS reads back for it (rds.force_ssl: pending-reboot, T-1557), or the plan never converges"
  }

  assert {
    condition     = one([for p in aws_db_parameter_group.this.parameter : p.value if p.name == "rds.force_ssl"]) == "1"
    error_message = "T-1557 changes only the apply_method of rds.force_ssl: the value stays 1 (TLS required)"
  }

  assert {
    condition = (
      length(aws_db_parameter_group.this.parameter) == length(regexall("(?m)^  parameter \\{", file("modules/rds/main.tf"))) &&
      length(aws_db_parameter_group.this.parameter) == length(regexall("(?m)^    apply_method += \"(immediate|pending-reboot)\"$", file("modules/rds/main.tf")))
    )
    error_message = "modules/rds/main.tf: every `parameter` block must set apply_method literally (immediate or pending-reboot); none may rely on the provider default (T-1557)"
  }
}
