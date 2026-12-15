output "api_urls" {
  description = "Each market's API, keyed by market (T-0026)."
  value       = { for k, h in local.market_hosts : k => "https://${h.api}" }
}

output "api_host_headers" {
  description = "The hosts each market's api listener rule matches; IL's also carries api.<domain> (T-1174)."
  value       = local.api_host_headers
}

output "market_codes" {
  description = "MARKET codes of the markets this environment builds (var.markets), as the alarms module receives them."
  value       = local.market_codes
}

output "hosts" {
  value = merge(local.hosts, { markets = local.market_hosts })
}

output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "rds_address" {
  value = module.rds.address
}

output "rds_master_user_secret_arn" {
  value = module.rds.master_user_secret_arn
}

output "secret_arns" {
  description = "Secret containers whose values operators set with put-secret-value."
  value       = module.secrets.arns
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "break_glass_role_arn" {
  value = length(aws_iam_role.break_glass) == 0 ? null : aws_iam_role.break_glass[0].arn
}

output "migrate_task" {
  description = "What `aws ecs run-task` needs to prepare the database (T-0044): the task definition, the cluster and the network configuration (private subnets, no public IP)."
  value = {
    task_definition       = module.migrate.task_definition_family
    cluster               = aws_ecs_cluster.this.name
    network_configuration = module.migrate.network_configuration
    container             = module.migrate.container_name
  }
}
