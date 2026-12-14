# Plan-mode checks for modules/ecs-service: private networking, secrets via Secrets Manager only,
# autoscaling bounds.

mock_provider "aws" {
  # Policy documents are validated as JSON at plan time, so the mock must return real JSON.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  name            = "zuz-test-api"
  cluster_arn     = "arn:aws:ecs:us-east-1:111111111111:cluster/zuz-test"
  cluster_name    = "zuz-test"
  vpc_id          = "vpc-00000000000000000"
  subnet_ids      = ["subnet-0000000000000000a", "subnet-0000000000000000b", "subnet-0000000000000000c"]
  image           = "111111111111.dkr.ecr.us-east-1.amazonaws.com/zuz/api:test"
  log_kms_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  secrets = {
    PGPASSWORD = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/test/db-app-password-AbCdEf"
  }
  ingress = {
    listener_arn          = "arn:aws:elasticloadbalancing:us-east-1:111111111111:listener/app/zuz-test/0000000000000000/0000000000000000"
    alb_security_group_id = "sg-0000000000000000a"
    host_headers          = ["api.test.zuz.example"]
    priority              = 10
  }
}

run "api_service" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  assert {
    condition     = aws_ecs_service.this.network_configuration[0].assign_public_ip == false
    error_message = "tasks must not get public IPs"
  }

  assert {
    condition     = aws_ecs_service.this.launch_type == "FARGATE" && aws_ecs_task_definition.this.cpu == "1024" && aws_ecs_task_definition.this.memory == "2048"
    error_message = "api sizing is Fargate 1 vCPU / 2 GB"
  }

  assert {
    condition     = aws_appautoscaling_target.this.min_capacity == 2 && aws_appautoscaling_target.this.max_capacity == 8
    error_message = "api scales 2-8 tasks"
  }

  assert {
    condition     = aws_appautoscaling_policy.cpu.target_tracking_scaling_policy_configuration[0].target_value == 60
    error_message = "CPU target is 60%"
  }

  assert {
    condition     = length(regexall("\"secrets\":\\[\\{\"name\":\"PGPASSWORD\",\"valueFrom\":\"arn:aws:secretsmanager", aws_ecs_task_definition.this.container_definitions)) == 1
    error_message = "secrets must be injected from Secrets Manager"
  }

  assert {
    condition     = length(regexall("PGPASSWORD\",\"value\"", aws_ecs_task_definition.this.container_definitions)) == 0
    error_message = "a secret must never appear as a plain environment value"
  }

  assert {
    condition     = aws_cloudwatch_log_group.this.kms_key_id == var.log_kms_key_arn
    error_message = "log group must be CMK-encrypted"
  }

  assert {
    condition     = length(aws_lb_target_group.this) == 1 && length(aws_lb_listener_rule.this) == 1
    error_message = "ingress attaches a target group and a host rule"
  }
}

run "worker_without_ingress" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name         = "zuz-test-worker"
    cpu          = 512
    memory       = 1024
    max_capacity = 6
    ingress      = null
  }

  assert {
    condition     = length(aws_lb_target_group.this) == 0 && length(aws_vpc_security_group_ingress_rule.from_alb) == 0
    error_message = "workers have no inbound path"
  }
}

# T-1401's split (T-1404): the execution role's grants and the task role's (from task_policy_json) are listed for the permission-boundary tests.
run "grants_are_listed" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    task_policy_json = jsonencode({ Version = "2012-10-17", Statement = [{ Sid = "Send", Effect = "Allow", Action = ["ses:SendEmail"], Resource = ["arn:aws:ses:us-east-1:111111111111:identity/zuz.example"] }] })
  }

  assert {
    condition     = toset([for g in output.iam_role_grants : g.role]) == toset(["execution", "task"]) && length(output.iam_role_grants) == 3 && one([for g in output.iam_role_grants : g.actions if g.role == "task"]) == ["ses:SendEmail"]
    error_message = "the execution role's two grants and the task role's one are listed"
  }
}

# T-1543: the Postgres egress rule's existence is decided by the bool database_access, which is known at plan time, never by the
# security group id (a first apply makes that group in the same run, so it is unknown while `count` is evaluated). The whole-root proof,
# with the id really unknown, is first-apply-known-counts.tftest.hcl; these runs pin the module's own contract.
run "no_database_access_by_default" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  assert {
    condition     = length(aws_vpc_security_group_egress_rule.postgres) == 0
    error_message = "a service with no database_access has no Postgres egress rule"
  }
}

run "database_access_adds_the_postgres_rule" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    database_access            = true
    database_security_group_id = "sg-0000000000000000d"
  }

  assert {
    condition     = length(aws_vpc_security_group_egress_rule.postgres) == 1 && aws_vpc_security_group_egress_rule.postgres[0].from_port == 5432 && aws_vpc_security_group_egress_rule.postgres[0].referenced_security_group_id == "sg-0000000000000000d"
    error_message = "database_access = true with the database's security group opens egress on 5432 to it, as a single rule at index [0]"
  }
}

run "database_access_without_a_group_is_refused" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    database_access = true
  }

  expect_failures = [var.database_security_group_id]
}

run "a_group_without_database_access_is_refused" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    database_security_group_id = "sg-0000000000000000d"
  }

  expect_failures = [var.database_security_group_id]
}
