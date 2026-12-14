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

output "rds_multi_az" {
  description = "Whether staging's database has a Multi-AZ standby (T-1540: false unless var.db_multi_az)."
  value       = module.rds.multi_az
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

output "deploy_record_role_arn" {
  description = "zuz-deploy-record (T-0089), the only role that may write staging's deploy record; composed, so it equals the ARN envs/shared passes to module.oidc (T-0076)."
  value       = local.deploy_record_role_arn
}

output "client_vpn_endpoint_id" {
  value = module.network.client_vpn_endpoint_id
}

output "preview_parameter_prefix" {
  description = "SSM prefix infra/preview reads."
  value       = "/zuz/staging/preview/"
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

output "deploy_boundary_arn" {
  description = "zuz-deploy-boundary (T-0039), the permissions boundary every zuz-* role zuz-deploy creates or changes must carry; infra/preview composes the same ARN."
  value       = aws_iam_policy.deploy_boundary.arn
}
