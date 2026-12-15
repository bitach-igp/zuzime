# T-1561: after the first apply autoscaling owns a service's desired_count (`ignore_changes` in modules/ecs-service), so a root that wants
# an existing service to stop cannot do it with desired_count alone: the plan keeps the old count. The bounds of the scalable target are
# what change, and Application Auto Scaling brings the service's count inside them. T-1561 relied on this to hold staging's admin service at 0
# (staging-admin-vpn.tftest.hcl; T-1499 removed that hold, the module's behaviour is unchanged). A file of its own, because the state of a module's applied runs carries across the runs of one file.

mock_provider "aws" {
  # The ECS service validates the ARNs it is given, and the run below applies.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/zuz-test" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:111111111111:task-definition/zuz-test-api:1" }
  }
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
  ingress = null # no load balancer here, so the mock needs no target group ARN
}

run "a_service_is_created_running" {
  command = apply

  module {
    source = "./modules/ecs-service"
  }

  variables {
    desired_count = 1
    min_capacity  = 1
    max_capacity  = 2
  }

  assert {
    condition     = aws_ecs_service.this.desired_count == 1 && aws_appautoscaling_target.this.min_capacity == 1 && aws_appautoscaling_target.this.max_capacity == 2
    error_message = "T-1561: the setup service runs one task, scaling 1 to 2"
  }
}

run "desired_count_alone_does_not_stop_an_existing_service_but_the_bounds_do" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    desired_count = 0
    min_capacity  = 0
    max_capacity  = 0
  }

  assert {
    condition     = aws_ecs_service.this.desired_count == 1
    error_message = "T-1561: desired_count is ignored once the service exists (autoscaling owns it); lowering it alone changes nothing"
  }

  assert {
    condition     = aws_appautoscaling_target.this.min_capacity == 0 && aws_appautoscaling_target.this.max_capacity == 0
    error_message = "T-1561: the scalable target's bounds follow the variables, which is what takes a running service to none"
  }

  assert {
    condition     = output.scaling.desired_count == 0 && output.scaling.min_capacity == 0 && output.scaling.max_capacity == 0
    error_message = "T-1561: the scaling output shows what the caller asked for (desired_count, min and max)"
  }
}
