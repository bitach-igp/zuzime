output "service_name" {
  value = aws_ecs_service.this.name
}

output "security_group_id" {
  value = aws_security_group.this.id
}

output "task_role_arn" {
  value = aws_iam_role.task.arn
}

output "task_role_name" {
  value = aws_iam_role.task.name
}

output "task_definition_arn" {
  value = aws_ecs_task_definition.this.arn
}

output "target_group_arn" {
  value = var.ingress == null ? null : aws_lb_target_group.this[0].arn
}

output "internal_target_group_arn" {
  description = "T-1544: the second target group (for an internal ALB), or null."
  value       = one(aws_lb_target_group.internal[*].arn)
}

output "log_group_name" {
  value = aws_cloudwatch_log_group.this.name
}

output "image" {
  description = "The container image the task runs."
  value       = var.image
}

output "environment" {
  description = "The container's plain environment (secrets travel separately, as ARNs)."
  value       = var.environment
}

output "iam_role_grants" {
  description = "T-1401: what the execution role's inline policy and the task role's policy (task_policy_json) grant (role, sid, actions, resources), for the test that judges every grant against zuz-prod-boundary. The execution role's managed policy is AWS's and is not listed."
  value = concat(
    [for s in data.aws_iam_policy_document.execution.statement : { role = "execution", sid = s.sid == null ? "" : s.sid, actions = tolist(s.actions), resources = tolist(s.resources) }],
    var.task_policy_json == null ? [] : [for s in jsondecode(var.task_policy_json).Statement : { role = "task", sid = try(s.Sid, ""), actions = flatten([s.Action]), resources = flatten([s.Resource]) }],
  )
}

output "security_group_names" {
  description = "T-1544: the name of every security group this module creates. EC2 allows one group per name in a VPC, so a root's test checks that no two modules in it share one."
  value       = [aws_security_group.this.name]
}

output "scaling" {
  description = "T-1561: the task count the service is created with and the bounds of its scalable target, for a root's test. Once the service exists, desired_count is ignored (autoscaling owns it), so the bounds are what move a running service."
  value = {
    desired_count = var.desired_count
    min_capacity  = aws_appautoscaling_target.this.min_capacity
    max_capacity  = aws_appautoscaling_target.this.max_capacity
  }
}
