output "preview_url" {
  description = "Base URL of the preview API (the OpenAPI server path /v1 sits under it)."
  value       = local.url
}

output "hostname" {
  value = local.hostname
}

output "database_name" {
  value = local.db_name
}

output "api_service_name" {
  value = module.api.service_name
}

output "worker_service_name" {
  value = module.worker.service_name
}

output "listener_priority" {
  description = "ALB listener-rule priority of the api: 999 when standing, 1000 + the PR number otherwise."
  value       = local.listener_priority
}

output "api_environment" {
  description = "The api container's plain environment (secrets travel separately, as ARNs)."
  value       = module.api.environment
}

output "worker_environment" {
  description = "The worker container's plain environment."
  value       = module.worker.environment
}
